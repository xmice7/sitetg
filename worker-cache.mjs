// Global In-Memory Caches for worker isolate
const memoryScheduleCache = new Map(); // cacheKey -> { ts, schedule, normalized }
const memoryAvatarCache = new Map();   // userId -> { buffer, contentType, ts }
const memoryUserLastSaved = new Map(); // userId -> ts
const memoryUinfoKvSaved = new Map();  // userId -> ts
const memorySentNotifs = new Set();    // tgChatId:gradeKey -> dedupe in RAM
const memoryDekanatCache = new Map();  // userId -> { ts, data }
const memoryDekanatCreds = new Map();  // userId -> { user_name, user_pwd }
const memoryUserSyncCache = new Map(); // uid -> syncData
const memoryUserCards = new Map();     // uid -> { id, name, username, group, ts }
const memoryUsernameToUid = new Map(); // username -> uid
const memoryDekanatLastChecked = new Map(); // userId -> ts

export { memoryScheduleCache, memoryUserCards, memoryDekanatCache, memoryUserLastSaved, memoryUsernameToUid, memoryUinfoKvSaved, memorySentNotifs, memoryDekanatCreds, memoryDekanatLastChecked, memoryAvatarCache, memoryUserSyncCache };
