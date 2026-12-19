import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
        import { getFirestore, doc, getDoc, setDoc, deleteDoc, collection, getDocs } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
        const firebaseConfig = {
            apiKey: "AIzaSyBH8JKNOBWTjxSIiHNVI8LiwK8u9sPyVTo",
            authDomain: "telegram-xmice.firebaseapp.com",
            projectId: "telegram-xmice",
            storageBucket: "telegram-xmice.firebasestorage.app",
            messagingSenderId: "553560381893",
            appId: "1:553560381893:web:827226c033a1f19b8893ac"
        };
        const app = initializeApp(firebaseConfig);
        const db  = getFirestore(app);

        window.fbGetAnnouncement = async (groupId='fep13') => {
            try { const snap = await getDoc(doc(db,groupId,"announcement")); return snap.exists()?snap.data():null; }
            catch(e) { console.error("Firebase read:",e); return null; }
        };
        window.fbGetAdmin = async (groupId='fep13') => {
            try { const snap = await getDoc(doc(db,groupId,"admin")); return snap.exists()?snap.data():{}; }
            catch(e) { console.error("Firebase admin read:",e); return {}; }
        };
        window.fbSetAdmin = async (groupId='fep13', data) => {
            try { await setDoc(doc(db,groupId,"admin"),data); return true; }
            catch(e) { console.error("Firebase admin write:",e); return false; }
        };
        window.fbIncrementView = async (groupId='fep13') => {
            try {
                const ref = doc(db,groupId,"stats");
                const today = new Date().toISOString().slice(0,10);
                const snap = await getDoc(ref);
                const d = snap.exists()?snap.data():{total:0,todayDate:'',todayCount:0,history:{}};
                const isToday = d.todayDate === today;
                const newTodayCount = isToday?(d.todayCount||0)+1:1;
                const history = d.history||{};
                history[today] = newTodayCount;
                const keys = Object.keys(history).sort();
                if(keys.length>14) delete history[keys[0]];
                await setDoc(ref,{ total:(d.total||0)+1, todayDate:today, todayCount:newTodayCount, history });
            } catch(e) {}
        };
        window.fbGetStats = async (groupId='fep13') => {
            try {
                const snap = await getDoc(doc(db,groupId,"stats"));
                if(!snap.exists()) return {total:0,todayCount:0,history:{}};
                const d = snap.data();
                const today = new Date().toISOString().slice(0,10);
                return { total:d.total||0, todayCount:d.todayDate===today?d.todayCount||0:0, history:d.history||{} };
            } catch(e) { return {total:0,todayCount:0,history:{}}; }
        };
        window.fbResetStats = async (groupId='fep13') => {
            try { await setDoc(doc(db,groupId,"stats"),{total:0,todayDate:'',todayCount:0,history:{}}); return true; }
            catch(e) { return false; }
        };

        window.fbSetAnnouncement = async (groupId='fep13', topic, text, imageUrl) => {
            try {
                const docRef = doc(db,groupId,"announcement");
                const snap = await getDoc(docRef);
                let history = [];
                if(snap.exists() && snap.data().history) {
                    history = snap.data().history;
                } else if (snap.exists() && (snap.data().text || snap.data().imageUrl || snap.data().topic)) {
                    history.push({
                        topic: snap.data().topic||'',
                        text: snap.data().text||'',
                        imageUrl: snap.data().imageUrl||'',
                        updatedAt: snap.data().updatedAt||Date.now()
                    });
                }
                const now = Date.now();
                if (text || imageUrl || topic) {
                    history.unshift({topic: topic||'', text, imageUrl: imageUrl||'', updatedAt: now});
                    if(history.length > 50) history.length = 50;
                }
                await setDoc(docRef,{topic:topic||'', text, imageUrl:imageUrl||'', updatedAt:now, history});
                return true;
            }
            catch(e) { console.error("Firebase write:",e); return false; }
        };

        window.fbDeleteAnnHistoryItem = async (groupId='fep13', timestamp) => {
            try {
                const docRef = doc(db, groupId, "announcement");
                const snap = await getDoc(docRef);
                if (snap.exists() && snap.data().history) {
                    const newHistory = snap.data().history.filter(h => h.updatedAt !== timestamp);
                    await setDoc(docRef, { history: newHistory }, { merge: true });
                    return true;
                }
                return false;
            } catch(e) { return false; }
        };

        window.fbGetLessonAnnouncements = async (groupId='fep13') => {
            try { const snap = await getDoc(doc(db,groupId,"lessonAnn")); return snap.exists()?snap.data():{items:[]}; }
            catch(e) { return {items:[]}; }
        };
        window.fbSetLessonAnnouncements = async (groupId='fep13', data) => {
            try { await setDoc(doc(db,groupId,"lessonAnn"),data); return true; }
            catch(e) { return false; }
        };
        window.fbGetScheduleMods = async (groupId='fep13') => {
            try { const snap = await getDoc(doc(db,groupId,"scheduleMods")); return snap.exists()?snap.data():{mods:[]}; }
            catch(e) { return {mods:[]}; }
        };
        window.fbSetScheduleMods = async (groupId='fep13', data) => {
            try { await setDoc(doc(db,groupId,"scheduleMods"),data); return true; }
            catch(e) { return false; }
        };

        window.fbGetUsers = async (groupId='fep13') => {
            try {
                const response = await window.adminDirectory();
                if (!response.ok) return [];
                const allDocs = (await response.json()).documents || [];
                if (!allDocs.length) return [];
                return allDocs.map(doc => {
                    const f = doc.fields || {};

                    let devices = [];
                    if (f.devices?.arrayValue?.values) {
                        devices = f.devices.arrayValue.values.map(v => {
                            const m = v.mapValue?.fields || {};
                            return {
                                id: m.id?.stringValue || '',
                                label: m.label?.stringValue || '',
                                last_seen: parseInt(m.last_seen?.integerValue || m.last_seen?.doubleValue || '0'),
                            };
                        }).filter(d => d.id);
                    }
                    const docId = f.id?.stringValue || (doc.name ? doc.name.split('/').pop() : '');
                    const firstName = (f.first_name?.stringValue || '').trim();
                    const lastName = (f.last_name?.stringValue || '').trim();
                    const username = (f.username?.stringValue || '').replace(/^@/, '').trim();
                    const name = f.name?.stringValue || f.full_name?.stringValue || [firstName, lastName].filter(Boolean).join(' ') || (username ? `@${username}` : '');
                    const displayName = f.display_name?.stringValue || (username ? (name && name !== `@${username}` ? `${name} (@${username})` : `@${username}`) : name);

                    return {
                        id: docId,
                        name: name,
                        full_name: f.full_name?.stringValue || name,
                        display_name: displayName,
                        first_name: firstName,
                        last_name: lastName,
                        username: username,
                        photo_url: f.photo_url?.stringValue || '',
                        last_seen: parseInt(f.last_seen?.integerValue || f.last_seen?.doubleValue || '0'),
                        last_seen_web: parseInt(f.last_seen_web?.integerValue || f.last_seen_web?.doubleValue || '0'),
                        last_seen_bot: parseInt(f.last_seen_bot?.integerValue || f.last_seen_bot?.doubleValue || '0'),
                        group: f.group?.stringValue || '',
                        devices,
                    };
                });
            } catch(e) { console.error('fbGetUsers error:', e); return []; }
        };


        function detectDevice() {
            const ua = navigator.userAgent;
            let hw = 'Невідомий';
            if (/iPhone/.test(ua)) hw = '📱 iPhone';
            else if (/iPad/.test(ua)) hw = '📱 iPad';
            else if (/Android.*Mobile/.test(ua)) hw = '📱 Android';
            else if (/Android/.test(ua)) hw = '📱 Android-планшет';
            else if (/Macintosh/.test(ua)) hw = '💻 Mac';
            else if (/Windows NT/.test(ua)) hw = '💻 Windows';
            else if (/Linux/.test(ua)) hw = '💻 Linux';

            let br = '';
            if (/TelegramBot/.test(ua)) br = 'Telegram';
            else if (/SamsungBrowser/.test(ua)) br = 'Samsung';
            else if (/OPR|Opera/.test(ua)) br = 'Opera';
            else if (/Edg\//.test(ua)) br = 'Edge';
            else if (/Chrome\//.test(ua)) br = 'Chrome';
            else if (/Safari\//.test(ua)) br = 'Safari';
            else if (/Firefox\//.test(ua)) br = 'Firefox';

            return { hw, br, label: hw + (br ? ' · ' + br : '') };
        }


        function getDeviceId() {
            let id = localStorage.getItem('_fep_device_id');
            if (!id) {
                id = 'dev_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
                localStorage.setItem('_fep_device_id', id);
            }
            return id;
        }

        window.fbUpdateUserLastSeen = async (userId, group, extraUserInfo = null) => {
            try {
                if (!userId) return;
                const deviceId = getDeviceId();
                const { label } = detectDevice();
                const now = Date.now();
                const userRef = doc(db, 'users', String(userId));

                let tgUser = extraUserInfo || null;
                if (!tgUser) {
                    try {
                        const twa = window.Telegram?.WebApp;
                        if (twa?.initDataUnsafe?.user?.id && String(twa.initDataUnsafe.user.id) === String(userId)) {
                            tgUser = twa.initDataUnsafe.user;
                        }
                    } catch(e) {}
                }
                if (!tgUser) {
                    try {
                        const cached = JSON.parse(localStorage.getItem('tg_user_cache') || 'null');
                        if (cached && String(cached.id) === String(userId)) {
                            tgUser = cached;
                        }
                    } catch(e) {}
                }

                const snap = await getDoc(userRef);
                const existingData = snap.exists() ? snap.data() : {};
                const existingDevices = existingData.devices || [];
                const firstSeen = existingData.first_seen || existingData.created_at || now;

                const otherDevices = existingDevices.filter(d => d.id !== deviceId);
                const updatedDevices = [
                    ...otherDevices,
                    { id: deviceId, label, last_seen: now }
                ];

                const firstName = (tgUser?.first_name || existingData.first_name || '').trim();
                const lastName = (tgUser?.last_name || existingData.last_name || '').trim();
                const rawUsername = (tgUser?.username || existingData.username || '').replace(/^@/, '').trim();
                const fullName = [firstName, lastName].filter(Boolean).join(' ') || (rawUsername ? `@${rawUsername}` : '');
                const displayName = rawUsername
                    ? (fullName && fullName !== `@${rawUsername}` ? `${fullName} (@${rawUsername})` : `@${rawUsername}`)
                    : (fullName || 'Користувач');

                const updatePayload = {
                    id: String(userId),
                    last_seen: now,
                    last_seen_web: now,
                    first_seen: firstSeen,
                    group: group || existingData.group || 'fep13',
                    devices: updatedDevices,
                };

                if (firstName) updatePayload.first_name = firstName;
                if (lastName) updatePayload.last_name = lastName;
                if (rawUsername) updatePayload.username = rawUsername;
                if (fullName) {
                    updatePayload.name = fullName;
                    updatePayload.full_name = fullName;
                }
                if (displayName) updatePayload.display_name = displayName;
                const photoUrl = tgUser?.photo_url || existingData.photo_url || '';
                if (photoUrl) updatePayload.photo_url = photoUrl;

                await setDoc(userRef, updatePayload, { merge: true });
                localStorage.setItem('app_first_reg_date', String(firstSeen));
            } catch(e) { console.error('fbUpdateUserLastSeen error:', e); }
        };

        window.fbUnlinkDevice = (userId, deviceId) =>
            window.adminDirectory({action:'unlink-device', userId, deviceId}).then(r=>r.ok).catch(()=>false);
        window.fbUnlinkUser = userId =>
            window.adminDirectory({action:'unlink-user', userId}).then(r=>r.ok).catch(()=>false);

        window.firebaseReady = true;
        window.dispatchEvent(new Event("firebase-ready"));
