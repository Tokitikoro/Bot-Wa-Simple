import fs from 'fs';
import path from 'path';

const DB_PATH = path.resolve('./users.json');
const ADMIN_KEYS = new Set(['40991738327113']);

function loadUsers() {
    if (!fs.existsSync(DB_PATH)) {
        return {};
    }
    try {
        const raw = fs.readFileSync(DB_PATH, 'utf-8');
        return JSON.parse(raw || '{}');
    } catch {
        return {};
    }
}

function saveUsers(data) {
    try {
        fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2), 'utf-8');
    } catch (err) {
        console.error('Gagal menyimpan users.json:', err?.message || err);
    }
}

function resolveRole(key, existingRole = 'user') {
    if (ADMIN_KEYS.has(key)) return 'admin';
    return existingRole === 'admin' ? 'admin' : 'user';
}

function normalizeHandle(raw) {
    return String(raw || '')
        .trim()
        .toLowerCase()
        .replace(/^@+/, '')
        .replace(/[^a-z0-9_]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 20);
}

function createDefaultUser(key, name = null, username = null) {
    return {
        phone: key,
        username: username || null,
        name: name || null,
        role: resolveRole(key),
        xp: 0,
        level: 1,
        messageCount: 0,
        imageCount: 0,
        lastXpAt: 0,
    };
}

export function getUserKey(msg) {
    const isGroup = msg.key.remoteJid?.endsWith('@g.us');
    const rawJid = isGroup ? (msg.key.participant || msg.key.remoteJid) : msg.key.remoteJid;
    return String(rawJid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

export function getUserByMsg(msg) {
    const key = getUserKey(msg);
    if (!key) return null;
    const users = loadUsers();
    return users[key] || null;
}

export function isProfileComplete(user) {
    return Boolean(user && user.username && user.name);
}

export function getUserRole(msg) {
    const key = getUserKey(msg);
    if (!key) return 'user';
    if (ADMIN_KEYS.has(key)) return 'admin';

    const users = loadUsers();
    return resolveRole(key, users[key]?.role);
}

export function isAdminUser(msg) {
    return getUserRole(msg) === 'admin';
}

export function registerUserProfile(msg, rawUsername, rawName) {
    const users = loadUsers();
    const key = getUserKey(msg);
    if (!key) return { error: 'ID pengguna tidak terbaca.' };

    const handle = normalizeHandle(rawUsername);
    if (handle.length < 3) {
        return {
            error: 'Username minimal *3 karakter* (hanya huruf, angka, atau underscore `_`).',
        };
    }

    const cleanName = String(rawName || '').trim().slice(0, 24);
    if (!cleanName) {
        return { error: 'Name wajib diisi (maks. 24 karakter).' };
    }

    const takenByOther = Object.entries(users).some(
        ([otherKey, u]) => otherKey !== key && u.username === handle
    );
    if (takenByOther) {
        return { error: `Username *@${handle}* sudah dipakai pengguna lain.` };
    }

    if (!users[key]) {
        users[key] = createDefaultUser(key, cleanName, handle);
    } else {
        users[key].username = handle;
        users[key].name = cleanName;
        users[key].role = resolveRole(key, users[key].role);
    }

    saveUsers(users);
    return { user: users[key] };
}

export function recordActivity(msg, xpGain = 10, cooldownMs = 15000, hasImage = false) {
    const users = loadUsers();
    const key = getUserKey(msg);
    if (!key) return null;

    const now = Date.now();
    const fallbackName = msg.pushName?.trim() || `User_${key.slice(-4)}`;

    if (!users[key]) {
        users[key] = createDefaultUser(key, fallbackName, null);
    }

    const user = users[key];
    user.phone = key;
    user.role = resolveRole(key, user.role);
    if (!user.name && msg.pushName?.trim()) {
        user.name = msg.pushName.trim().slice(0, 24);
    }

    user.messageCount = (user.messageCount || 0) + 1;
    user.imageCount = (user.imageCount || 0) + (hasImage ? 1 : 0);

    let leveledUp = false;
    let gained = 0;

    if (now - (user.lastXpAt || 0) >= cooldownMs) {
        const prevLevel = user.level || 1;
        user.xp = (user.xp || 0) + xpGain;
        gained = xpGain;
        user.lastXpAt = now;
        user.level = Math.floor(user.xp / 100) + 1;
        if (user.level > prevLevel) {
            leveledUp = true;
        }
    }

    saveUsers(users);
    return { user, gained, leveledUp };
}

export function setCustomName(msg, newName) {
    const users = loadUsers();
    const key = getUserKey(msg);
    const cleanName = String(newName || '').trim().slice(0, 24);
    if (!key || !cleanName) return null;

    if (!users[key]) {
        users[key] = createDefaultUser(key, cleanName, null);
    }

    users[key].name = cleanName;
    users[key].role = resolveRole(key, users[key].role);

    saveUsers(users);
    return users[key];
}

export function setUserHandle(msg, rawHandle) {
    const users = loadUsers();
    const key = getUserKey(msg);
    if (!key) return { error: 'ID pengguna tidak terbaca.' };

    const handle = normalizeHandle(rawHandle);
    if (handle.length < 3) {
        return {
            error: 'Username minimal *3 karakter* (hanya huruf, angka, atau underscore `_`).',
        };
    }

    const takenByOther = Object.entries(users).some(
        ([otherKey, u]) => otherKey !== key && u.username === handle
    );
    if (takenByOther) {
        return { error: `Username *@${handle}* sudah dipakai pengguna lain.` };
    }

    const fallbackName = msg.pushName?.trim() || `User_${key.slice(-4)}`;
    if (!users[key]) {
        users[key] = createDefaultUser(key, fallbackName, handle);
    }

    users[key].username = handle;
    users[key].role = resolveRole(key, users[key].role);

    saveUsers(users);
    return { user: users[key] };
}

export function getLeaderboard(limit = 5) {
    const users = loadUsers();
    return Object.values(users)
        .filter((u) => isProfileComplete(u))
        .sort((a, b) => (b.xp || 0) - (a.xp || 0) || (b.level || 1) - (a.level || 1))
        .slice(0, limit);
}

export function getAllUsers() {
    const users = loadUsers();
    return Object.values(users).sort(
        (a, b) => (b.xp || 0) - (a.xp || 0) || (b.level || 1) - (a.level || 1)
    );
}

export function setUserXp(targetKey, newXp) {
    const cleanKey = String(targetKey || '').replace(/\D/g, '');
    const parsedXp = Number(newXp);
    if (!cleanKey || !Number.isFinite(parsedXp) || parsedXp < 0) {
        return null;
    }

    const users = loadUsers();
    if (!users[cleanKey]) {
        users[cleanKey] = createDefaultUser(cleanKey, `User_${cleanKey.slice(-4)}`, null);
    }

    const safeXp = Math.floor(parsedXp);
    users[cleanKey].xp = safeXp;
    users[cleanKey].level = Math.floor(safeXp / 100) + 1;
    users[cleanKey].role = resolveRole(cleanKey, users[cleanKey].role);

    saveUsers(users);
    return users[cleanKey];
}

export function resetUserXp(targetKey) {
    return setUserXp(targetKey, 0);
}