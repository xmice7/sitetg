import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
        import { getFirestore, doc, getDoc } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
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

        // Public group reads go straight to Firestore. Only the Worker can write.
        async function content(group, kind, action, data, version, password) {
            const params = new URLSearchParams({group,kind,action});
            const read = action === 'read';
            const headers = getClientAuthHeaders({'Content-Type':'application/json'});
            if (password || adminPassword) headers['X-Admin-Password'] = password || adminPassword;
            const res = await fetch(getDekanatWorkerUrl()+'/api/content?'+params, {
                method:read?'GET':'POST', cache:'no-store', headers,
                body:read?undefined:JSON.stringify({data,version})
            });
            if (!res.ok) throw Error('Content request failed '+res.status);
            return res.json();
        }
        window.fbGetAnnouncement = async (groupId='fep13') => {
            try { const snap = await getDoc(doc(db,groupId,"announcement")); return snap.exists()?snap.data():null; }
            catch(e) { console.error("Firebase read:",e); return null; }
        };
        window.fbGetAdmin = async (groupId='fep13') => {
            try { const snap = await getDoc(doc(db,groupId,"admin")); return snap.exists()?snap.data():{}; }
            catch(e) { console.error("Firebase admin read:",e); return {}; }
        };
        window.fbSetAdmin = async (groupId='fep13', data) => {
            try { await content(groupId,'admin','save',data); return true; }
            catch(e) { console.error("Firebase admin write:",e); return false; }
        };
        window.fbIncrementView = (group='fep13') => content(group,'stats','view').catch(()=>null);
        window.fbGetStats = (group='fep13') => content(group,'stats','read').catch(()=>({total:0,todayCount:0,history:{}}));
        window.fbResetStats = (group='fep13') => content(group,'stats','reset').then(()=>true).catch(()=>false);

        window.fbSetAnnouncement = async (groupId='fep13', topic, text, imageUrl, password) => {
            try {
                const {data,version} = await content(groupId,'announcement','read',null,null,password);
                let history = [];
                if(data && data.history) {
                    history = data.history;
                } else if (data && (data.text || data.imageUrl || data.topic)) {
                    history.push({
                        topic: data.topic||'',
                        text: data.text||'',
                        imageUrl: data.imageUrl||'',
                        updatedAt: data.updatedAt||Date.now()
                    });
                }
                const now = Date.now();
                if (text || imageUrl || topic) {
                    history.unshift({topic: topic||'', text, imageUrl: imageUrl||'', updatedAt: now});
                    if(history.length > 50) history.length = 50;
                }
                await content(groupId,'announcement','save',{topic:topic||'', text, imageUrl:imageUrl||'', updatedAt:now, history},version,password);
                return true;
            }
            catch(e) { console.error("Firebase write:",e); return false; }
        };

        window.fbDeleteAnnHistoryItem = async (groupId='fep13', timestamp) => {
            try {
                const {data,version} = await content(groupId,'announcement','read');
                if (data && data.history) {
                    const newHistory = data.history.filter(h => h.updatedAt !== timestamp);
                    await content(groupId,'announcement','save',{history:newHistory},version);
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
            try { await content(groupId,'lessonAnn','save',data); return true; }
            catch(e) { return false; }
        };
        window.fbGetScheduleMods = async (groupId='fep13') => {
            try { const snap = await getDoc(doc(db,groupId,"scheduleMods")); return snap.exists()?snap.data():{mods:[]}; }
            catch(e) { return {mods:[]}; }
        };
        window.fbSetScheduleMods = async (groupId='fep13', data) => {
            try { await content(groupId,'scheduleMods','save',data); return true; }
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

        window.fbUpdateUserLastSeen = async (userId, group, user = {}) => {
            const {first_name, last_name, username, photo_url} = user;
            const name = [first_name,last_name].filter(Boolean).join(' ');
            const display_name = username ? (name ? name+' (@'+username+')' : '@'+username) : name;
            const info = {first_name,last_name,username,photo_url,name,full_name:name,display_name};
            return fetch(getDekanatWorkerUrl()+'/api/profile?userId='+encodeURIComponent(userId), {
                method:'POST',cache:'no-store',headers:getClientAuthHeaders({'Content-Type':'application/json'}),
                body:JSON.stringify({group,deviceId:getDeviceId(),label:detectDevice().label,info})
            });
        };

        window.fbUnlinkDevice = (userId, deviceId) =>
            window.adminDirectory({action:'unlink-device', userId, deviceId}).then(r=>r.ok).catch(()=>false);
        window.fbUnlinkUser = userId =>
            window.adminDirectory({action:'unlink-user', userId}).then(r=>r.ok).catch(()=>false);

        window.firebaseReady = true;
        window.dispatchEvent(new Event("firebase-ready"));
