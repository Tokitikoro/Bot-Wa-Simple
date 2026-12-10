import 'dotenv/config';
import makeWASocket, { useMultiFileAuthState, DisconnectReason, downloadMediaMessage } from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import qrcode from 'qrcode-terminal';
import pino from 'pino';
import readline from 'readline';
import { GoogleGenAI } from '@google/genai';
import {
    getUserByMsg,
    isProfileComplete,
    registerUserProfile,
    recordActivity,
    setCustomName,
    setUserHandle,
    getLeaderboard,
    getAllUsers,
    getUserRole,
    isAdminUser,
    setUserXp,
    resetUserXp,
} from './userStore.js';

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
    console.error('PERINGATAN: GEMINI_API_KEY belum terbaca! Cek file .env Anda.');
}

const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;

function askQuestion(query) {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
    });
    return new Promise((resolve) =>
        rl.question(query, (ans) => {
            rl.close();
            resolve(ans.trim());
        })
    );
}

let loginMethod = null;
let phoneNumber = '';
let pairingRequested = false;

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info');

    if (!state.creds.registered && loginMethod === null) {
        console.log('\nPilih metode login WhatsApp:');
        console.log('1. QR Code');
        console.log('2. Pairing Code (Nomor HP)');
        const choice = await askQuestion('Masukkan pilihan (1/2): ');

        if (choice === '2') {
            loginMethod = '2';
            const rawPhone = await askQuestion(
                'Masukkan nomor WA bot (contoh: 6281234567890, tanpa + atau spasi): '
            );
            let cleaned = rawPhone.replace(/[^0-9]/g, '');
            if (cleaned.startsWith('0')) {
                cleaned = '62' + cleaned.slice(1);
            }
            phoneNumber = cleaned;
        } else {
            loginMethod = '1';
        }
    }

    const sock = makeWASocket({
        auth: state,
        logger: pino({ level: 'silent' }),
        ...(loginMethod === '2' ? { browser: ['Windows', 'Chrome', '120.0.0'] } : {}),
    });

    if (!state.creds.registered && loginMethod === '2' && phoneNumber && !pairingRequested) {
        pairingRequested = true;
        setTimeout(async () => {
            try {
                const code = await sock.requestPairingCode(phoneNumber);
                console.log('\n====================================');
                console.log('PAIRING CODE ANDA:', code);
                console.log('Nomor tujuan:', phoneNumber);
                console.log('Masukkan kode ini di HP:');
                console.log('WhatsApp > Perangkat Tertaut > Tautkan dengan nomor telepon');
                console.log('====================================\n');
            } catch (err) {
                pairingRequested = false;
                console.error('Gagal meminta pairing code:', err?.message || err);
            }
        }, 4000);
    }

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr && loginMethod === '1') {
            console.log('\nScan QR Code ini di WhatsApp (Perangkat Tertaut):');
            qrcode.generate(qr, { small: true });
        }

        if (connection === 'close') {
            const statusCode = (lastDisconnect?.error instanceof Boom)
                ? lastDisconnect.error.output?.statusCode
                : undefined;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

            console.log('Koneksi tertutup. Kode:', statusCode || 'unknown');
            if (shouldReconnect) {
                setTimeout(() => startBot(), 3000);
            } else {
                console.log('Sesi logged out. Hapus folder auth_info lalu jalankan ulang.');
            }
        } else if (connection === 'open') {
            console.log('Bot WhatsApp AI berhasil terhubung!');
        }
    });

    const chatHistory = new Map();
    const MAX_HISTORY = 10;

    sock.ev.on('messages.upsert', async ({ messages }) => {
        const msg = messages[0];
        if (!msg?.message || msg.key.fromMe) return;

        const sender = msg.key.remoteJid;
        const isGroup = sender.endsWith('@g.us');

        const contextInfo =
            msg.message?.extendedTextMessage?.contextInfo ||
            msg.message?.imageMessage?.contextInfo ||
            msg.message?.videoMessage?.contextInfo ||
            {};

        const directImageMsg = msg.message?.imageMessage;
        const quotedImageMsg = contextInfo.quotedMessage?.imageMessage;
        const activeImageMsg = directImageMsg || quotedImageMsg || null;

        // Objek pesan yang siap diunduh oleh downloadMediaMessage (baik foto baru maupun foto yang di-reply)
        const downloadableImageMessage = directImageMsg
            ? msg
            : quotedImageMsg
              ? {
                    key: {
                        remoteJid: sender,
                        fromMe: false,
                        id: contextInfo.stanzaId || msg.key.id,
                        ...(isGroup && contextInfo.participant
                            ? { participant: contextInfo.participant }
                            : {}),
                    },
                    message: { imageMessage: quotedImageMsg },
                }
              : null;

        const text =
            msg.message.conversation ||
            msg.message.extendedTextMessage?.text ||
            msg.message.imageMessage?.caption ||
            msg.message.videoMessage?.caption ||
            '';

        if (!text.trim() && !activeImageMsg) return;

        if (isGroup) {
            const mentionedJids = contextInfo.mentionedJid || [];
            const botNumber = sock.user.id.split(':')[0].replace(/\D/g, '');
            const botLidNumber = sock.user.lid
                ? sock.user.lid.split(':')[0].replace(/\D/g, '')
                : '';

            console.log('DEBUG GRUP:', {
                botNumber,
                botLidNumber,
                mentionedJids,
                participant: contextInfo.participant,
                text,
                hasImage: Boolean(activeImageMsg),
                imageSource: directImageMsg ? 'direct' : quotedImageMsg ? 'quoted' : 'none',
            });

            const isTagged = mentionedJids.some((jid) => {
                const num = jid.split('@')[0].split(':')[0].replace(/\D/g, '');
                return num === botNumber || (botLidNumber && num === botLidNumber);
            });

            const participantNum = contextInfo.participant
                ? contextInfo.participant.split('@')[0].split(':')[0].replace(/\D/g, '')
                : '';
            const isRepliedToBot =
                participantNum === botNumber || (botLidNumber && participantNum === botLidNumber);

            if (!isTagged && !isRepliedToBot) return;
        }

        let cleanText = text.replace(/@\d+/g, '').trim();
        if (!cleanText) {
            cleanText = activeImageMsg
                ? 'Jelaskan isi gambar ini dengan jelas dan singkat.'
                : 'Halo, ada yang bisa dibantu?';
        }

        const lowerClean = cleanText.toLowerCase();

        // Pendaftaran wajib di awal: !daftar <username> <name>
        if (lowerClean.startsWith('!daftar')) {
            const args = cleanText.slice('!daftar'.length).trim().split(/\s+/);
            const rawUsername = args[0] || '';
            const rawName = args.slice(1).join(' ').trim();

            if (!rawUsername || !rawName) {
                await sock.sendMessage(
                    sender,
                    {
                        text: 'Wajib set *username* dan *name* terlebih dahulu!\nKetik:\n*!daftar <username> <name>*\nContoh: *!daftar refan_stars Refan*',
                    },
                    { quoted: msg }
                );
                return;
            }

            const result = registerUserProfile(msg, rawUsername, rawName);
            if (result.error) {
                await sock.sendMessage(sender, { text: result.error }, { quoted: msg });
                return;
            }

            await sock.sendMessage(
                sender,
                {
                    text: `Profil tersimpan! Halo *${result.user.name}* (@${result.user.username}), sekarang semua command dan fitur AI sudah terbuka.`,
                },
                { quoted: msg }
            );
            return;
        }

        // Blokir semua command lain & AI jika name atau username belum diisi
        const existingUser = getUserByMsg(msg);
        if (!isProfileComplete(existingUser)) {
            await sock.sendMessage(
                sender,
                {
                    text: 'Kamu belum bisa mengakses command atau fitur AI sebelum mengisi *name* dan *username*.\n\nSilakan daftar dulu dengan format:\n*!daftar <username> <name>*\nContoh: *!daftar refan_stars Refan*',
                },
                { quoted: msg }
            );
            return;
        }

        // Ganti nama tampilan custom: !setnama NamaBaru
        if (lowerClean.startsWith('!setnama ')) {
            const customName = cleanText.slice(9).trim().slice(0, 24);
            if (!customName) {
                await sock.sendMessage(sender, { text: 'Contoh pakai: *!setnama Refan*' }, { quoted: msg });
                return;
            }
            const updated = setCustomName(msg, customName);
            await sock.sendMessage(
                sender,
                { text: `Name kamu sekarang disimpan sebagai *${updated.name}*.` },
                { quoted: msg }
            );
            return;
        }

        // Ganti username unik: !setusername namamu
        if (lowerClean.startsWith('!setusername')) {
            const rawHandle = cleanText.slice('!setusername'.length).trim();
            if (!rawHandle) {
                await sock.sendMessage(
                    sender,
                    { text: 'Contoh pakai: *!setusername refan_stars*' },
                    { quoted: msg }
                );
                return;
            }

            const result = setUserHandle(msg, rawHandle);
            if (result.error) {
                await sock.sendMessage(sender, { text: result.error }, { quoted: msg });
                return;
            }

            await sock.sendMessage(
                sender,
                { text: `Username kamu berhasil diatur menjadi *@${result.user.username}*.` },
                { quoted: msg }
            );
            return;
        }

        // Catat aktivitas & XP user (tanpa memanggil Gemini jika hanya cek perintah)
        const activity = recordActivity(msg, 10, 15000, Boolean(activeImageMsg));
        const currentUser = activity?.user;
        const currentRole = getUserRole(msg);

        // Cek role sendiri
        if (lowerClean === '!role') {
            await sock.sendMessage(
                sender,
                { text: `Role kamu saat ini: *${currentRole.toUpperCase()}*` },
                { quoted: msg }
            );
            return;
        }

        // Reset riwayat chat (khusus admin)
        if (lowerClean === '!reset') {
            if (!isAdminUser(msg)) {
                await sock.sendMessage(
                    sender,
                    { text: 'Command *!reset* hanya bisa digunakan oleh *admin*.' },
                    { quoted: msg }
                );
                return;
            }

            chatHistory.delete(sender);
            await sock.sendMessage(
                sender,
                { text: 'Riwayat obrolan pada chat ini berhasil direset.' },
                { quoted: msg }
            );
            return;
        }

        // Cek profil sendiri
        if (lowerClean === '!profil' || lowerClean === '!profile') {
            const nextLevelXp = currentUser.level * 100;
            const remainingXp = Math.max(0, nextLevelXp - currentUser.xp);
            const profilText = [
                `*Profil Pengguna*`,
                `• Name: *${currentUser.name}*`,
                `• Username: *@${currentUser.username}*`,
                `• Role: *${currentRole.toUpperCase()}*`,
                `• Nomor: *${currentUser.phone}*`,
                `• Level: *${currentUser.level}* (${currentUser.xp} XP)`,
                `• Kurang *${remainingXp} XP* lagi ke Level *${currentUser.level + 1}*`,
                `• Total Chat Terhitung: *${currentUser.messageCount}*`,
                `• Total Gambar Dikirim: *${currentUser.imageCount || 0}*`,
            ].join('\n');

            await sock.sendMessage(sender, { text: profilText }, { quoted: msg });
            return;
        }

        // Cek leaderboard
        if (lowerClean === '!leaderboard' || lowerClean === '!top') {
            const topUsers = getLeaderboard(5);
            if (topUsers.length === 0) {
                await sock.sendMessage(sender, { text: 'Belum ada data peringkat.' }, { quoted: msg });
                return;
            }
            const lines = topUsers.map(
                (u, idx) => `${idx + 1}. *${u.name}* (@${u.username}) — Lv.*${u.level}* (${u.xp} XP)`
            );
            await sock.sendMessage(
                sender,
                { text: `*Papan Peringkat XP*\n${lines.join('\n')}` },
                { quoted: msg }
            );
            return;
        }

        // Daftar command bot
        if (lowerClean === '!help') {
            const helpLines = [
                `*Daftar Command Bot*`,
                `• *!help* — menampilkan daftar perintah bot`,
                `• *!daftar <username> <name>* — mendaftarkan username dan name`,
                `• *!setnama <name>* — mengubah name (maks. 24 karakter)`,
                `• *!setusername <username>* — mengganti username unik`,
                `• *!profil* — melihat level, XP, role, total chat, dan gambar`,
                `• *!role* — mengecek role akunmu saat ini`,
                `• *!leaderboard* — melihat 5 pengguna dengan XP tertinggi`,
            ];

            if (isAdminUser(msg)) {
                helpLines.push(
                    ``,
                    `*Command Admin*`,
                    `• *!reset* — mereset riwayat konteks chat AI di obrolan ini`,
                    `• *!users* — melihat daftar seluruh user beserta ID/nomor dan XP`,
                    `• *!setxp <@user / reply / id> <xp>* — mengatur XP pengguna`,
                    `• *!resetxp <@user / reply / id>* — mereset XP pengguna ke 0`
                );
            }

            await sock.sendMessage(
                sender,
                { text: helpLines.join('\n') },
                { quoted: msg }
            );
            return;
        }

        const quotedId = String(contextInfo.participant || '')
            .split('@')[0]
            .split(':')[0]
            .replace(/\D/g, '');

        const mentionedIds = (contextInfo.mentionedJid || [])
            .map((jid) => jid.split('@')[0].split(':')[0].replace(/\D/g, ''))
            .filter(Boolean);

        // Admin: lihat daftar seluruh user -> !users
        if (lowerClean === '!users') {
            if (!isAdminUser(msg)) {
                await sock.sendMessage(
                    sender,
                    { text: 'Command *!users* hanya bisa digunakan oleh *admin*.' },
                    { quoted: msg }
                );
                return;
            }

            const allUsers = getAllUsers();
            if (allUsers.length === 0) {
                await sock.sendMessage(sender, { text: 'Belum ada data user.' }, { quoted: msg });
                return;
            }

            const lines = allUsers.map((u, i) => {
                const displayName = u.name || '-';
                const handleTag = u.username ? ` (@${u.username})` : ' (@-)';
                return `${i + 1}. *${displayName}*${handleTag} — \`${u.phone}\` | Lv.*${u.level}* (${u.xp} XP)`;
            });
            await sock.sendMessage(
                sender,
                { text: `*Daftar User*\n${lines.join('\n')}` },
                { quoted: msg }
            );
            return;
        }

        // Admin: set XP -> reply / @mention + <xp>, atau !setxp <id> <xp>
        if (lowerClean.startsWith('!setxp ')) {
            if (!isAdminUser(msg)) {
                await sock.sendMessage(
                    sender,
                    { text: 'Command *!setxp* hanya bisa digunakan oleh *admin*.' },
                    { quoted: msg }
                );
                return;
            }

            const parts = cleanText.trim().split(/\s+/);
            let targetId = '';
            let xpVal = NaN;

            if (quotedId && parts.length === 2) {
                targetId = quotedId;
                xpVal = Number(parts[1]);
            } else if (mentionedIds.length > 0) {
                targetId = mentionedIds[0];
                const numPart = parts.slice(1).find((p) => !p.startsWith('@') && /^\d+$/.test(p));
                xpVal = Number(numPart);
            } else {
                targetId = (parts[1] || '').replace(/\D/g, '');
                xpVal = Number(parts[2]);
            }

            if (!targetId || !Number.isFinite(xpVal) || xpVal < 0) {
                await sock.sendMessage(
                    sender,
                    {
                        text: 'Format salah.\nPakai salah satu cara ini:\n• *Reply* pesan user lalu ketik *!setxp 250*\n• Di grup ketik *!setxp @user 250*\n• Atau *!setxp <id> 250*',
                    },
                    { quoted: msg }
                );
                return;
            }

            const updated = setUserXp(targetId, xpVal);
            const targetLabel = updated.name || updated.username || updated.phone;
            await sock.sendMessage(
                sender,
                {
                    text: `XP *${targetLabel}* (\`${updated.phone}\`) diatur menjadi *${updated.xp} XP* (Level *${updated.level}*).`,
                },
                { quoted: msg }
            );
            return;
        }

        // Admin: reset XP -> reply / @mention, atau !resetxp <id>
        if (lowerClean === '!resetxp' || lowerClean.startsWith('!resetxp ')) {
            if (!isAdminUser(msg)) {
                await sock.sendMessage(
                    sender,
                    { text: 'Command *!resetxp* hanya bisa digunakan oleh *admin*.' },
                    { quoted: msg }
                );
                return;
            }

            const parts = cleanText.trim().split(/\s+/);
            const argId = (parts[1] || '').startsWith('@')
                ? ''
                : (parts[1] || '').replace(/\D/g, '');
            const targetId = quotedId || mentionedIds[0] || argId;

            if (!targetId) {
                await sock.sendMessage(
                    sender,
                    {
                        text: 'Format salah.\nPakai salah satu cara ini:\n• *Reply* pesan user lalu ketik *!resetxp*\n• Di grup ketik *!resetxp @user*\n• Atau *!resetxp <id>*',
                    },
                    { quoted: msg }
                );
                return;
            }

            const updated = resetUserXp(targetId);
            const targetLabel = updated.name || updated.username || updated.phone;
            await sock.sendMessage(
                sender,
                {
                    text: `XP *${targetLabel}* (\`${updated.phone}\`) berhasil direset ke *0 XP* (Level *${updated.level}*).`,
                },
                { quoted: msg }
            );
            return;
        }

        if (!ai) return;

        const prevHistory = chatHistory.get(sender) || [];
        const userParts = [];

        try {
            await sock.sendPresenceUpdate('composing', sender);

            if (activeImageMsg && downloadableImageMessage) {
                const buffer = await downloadMediaMessage(
                    downloadableImageMessage,
                    'buffer',
                    {},
                    { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
                );

                console.log('DEBUG IMAGE BUFFER:', {
                    source: directImageMsg ? 'direct' : 'quoted',
                    byteLength: buffer?.length || 0,
                    mimeType: activeImageMsg.mimetype,
                });

                userParts.push({
                    inlineData: {
                        data: buffer.toString('base64'),
                        mimeType: activeImageMsg.mimetype || 'image/jpeg',
                    },
                });
            }

            userParts.push({ text: cleanText });

            const contents = [
                ...prevHistory,
                { role: 'user', parts: userParts },
            ];

            const userContext = currentUser
                ? ` Nama panggilan pengguna: ${currentUser.name}, level: ${currentUser.level}. Sapa ia dengan namanya secara wajar tanpa perlu menyebutkan nomor atau ID.`
                : '';

            const response = await ai.models.generateContent({
                model: 'gemini-3.5-flash-lite',
                contents,
                config: {
                    systemInstruction:
                        `Jawablah dengan jelas dan ringkas. Gunakan format WhatsApp: tebal pakai satu bintang (*teks*), miring pakai satu underscore (_teks_), dan hindari tanda bintang ganda (**).${userContext}`,
                },
            });

            const replyText = response.text || '';
            const finalReply = activity?.leveledUp
                ? `${replyText}\n\n🎉 *Level Up!* Selamat *${currentUser.name}*, kamu naik ke *Level ${currentUser.level}*!`
                : replyText;

            const usage = response.usageMetadata;

            console.log('TOKEN USAGE:', {
                promptTokenCount: usage?.promptTokenCount,
                candidatesTokenCount: usage?.candidatesTokenCount,
                totalTokenCount: usage?.totalTokenCount,
            });

            const historyUserText = activeImageMsg ? `[Gambar] ${cleanText}` : cleanText;
            const updatedHistory = [
                ...prevHistory,
                { role: 'user', parts: [{ text: historyUserText }] },
                { role: 'model', parts: [{ text: replyText }] },
            ].slice(-MAX_HISTORY);

            chatHistory.set(sender, updatedHistory);

            await sock.sendMessage(sender, { text: finalReply }, { quoted: msg });
        } catch (error) {
            console.error('Error:', error);
            await sock.sendMessage(sender, { text: 'Maaf, AI sedang mengalami gangguan.' });
        }
    });
}

process.on('unhandledRejection', (err) => {
    console.error('UNHANDLED REJECTION:', err);
});

process.on('uncaughtException', (err) => {
    console.error('UNCAUGHT EXCEPTION:', err);
});

startBot().catch((err) => {
    console.error('STARTBOT ERROR:', err);
});