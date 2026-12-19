function initAnnouncement() {
    const editor = document.getElementById('ann-editor');
    const topicInput = document.getElementById('ann-topic-input');
    const topicDisplay = document.getElementById('ann-topic-display');
    const textarea = document.getElementById('ann-textarea');
    const passInput = document.getElementById('ann-pass');
    const saveBtn = document.getElementById('ann-save-btn');
    const cancelBtn = document.getElementById('ann-cancel-btn');
    const clearBtn = document.getElementById('ann-clear-btn');
    const textDisplay = document.getElementById('ann-text-display');
    const updatedEl = document.getElementById('ann-updated-at');
    const secretTrig = document.getElementById('useful-secret-trigger');
    const expandBtn = document.getElementById('ann-expand-btn');
    const expandLabel = document.getElementById('ann-expand-label');
    const annStripeTop = document.querySelector('.ann-stripe-top');

    const historyBtn = document.getElementById('ann-history-btn');
    const historyModal = document.getElementById('ann-history-modal');
    const closeHistoryBtn = document.getElementById('close-ann-history');
    const historyList = document.getElementById('ann-history-list');

    let tapCount = 0, tapTimer = null;
    secretTrig.addEventListener('click', () => {
        tapCount++;
        clearTimeout(tapTimer);
        secretTrig.style.opacity = '0.5';
        setTimeout(() => { secretTrig.style.opacity = ''; }, 80);
        if (tapCount >= 5) { tapCount = 0; editor.classList.contains('open') ? closeEditor() : openEditor(); }
        else { tapTimer = setTimeout(() => { tapCount = 0; }, 1500); }
    });

    expandBtn.addEventListener('click', () => {
        const isExp = textDisplay.classList.contains('expanded');
        textDisplay.classList.toggle('expanded', !isExp);
        expandBtn.classList.toggle('expanded', !isExp);
        expandLabel.textContent = isExp ? 'Читати більше' : 'Згорнути';
    });

    function applyBanner(imageUrl) {
        if (imageUrl && imageUrl.trim()) {
            annStripeTop.style.backgroundImage = `url('${imageUrl.trim()}')`;
            annStripeTop.classList.add('has-image');
        } else {
            annStripeTop.style.backgroundImage = '';
            annStripeTop.classList.remove('has-image');
        }
    }

    function showText(topic, text, ts, imageUrl) {
        applyBanner(imageUrl);
        topicDisplay.textContent = topic || ('Для групи ' + getGroupLabel(state.scheduleGroup));
        const lastSeen = gget(state.scheduleGroup,'ann_last_seen','');
        const currentTs = ts ? ts.toString() : '';
        const badge = document.getElementById('unread-badge');
        if (text && text.trim() && currentTs && currentTs !== lastSeen) {
            if (badge) badge.style.display = 'flex';
        } else {
            if (badge) badge.style.display = 'none';
        }

        if (text && text.trim()) {
            textDisplay.textContent = text;
            textDisplay.className = 'ann-body-text';
            setTimeout(() => {
                if (textDisplay.scrollHeight > textDisplay.clientHeight + 2) {
                    expandBtn.classList.add('visible');
                    expandBtn.classList.remove('expanded');
                    expandLabel.textContent = 'Читати більше';
                } else { expandBtn.classList.remove('visible'); }
            }, 50);
            if (ts) {
                const d = new Date(typeof ts === 'number' ? ts : parseInt(ts));
                updatedEl.style.display = 'flex';
                updatedEl.querySelector('span').textContent = 'Оновлено: ' + d.toLocaleDateString('uk-UA', { day:'numeric', month:'long' }) + ' о ' + d.toLocaleTimeString('uk-UA', { hour:'2-digit', minute:'2-digit' });
            }
        } else {
            textDisplay.innerHTML = '<span class="ann-empty-hint">Оголошень поки немає.</span>';
            textDisplay.className = '';
            expandBtn.classList.remove('visible');
            updatedEl.style.display = 'none';
        }
    }

    document.querySelectorAll('.nav-item').forEach(btn => {
        btn.addEventListener('click', () => {
            if (btn.dataset.page === 'useful') {
                const ts = gget(state.scheduleGroup,'ann_cache_ts','');
                if (ts) gset(state.scheduleGroup,'ann_last_seen', ts);
                const badge = document.getElementById('unread-badge');
                if (badge) badge.style.display = 'none';
            }
        });
    });

    async function loadAnnouncement() {
        const cachedTopic = gget(state.scheduleGroup,'ann_cache_topic','');
        const cachedText = gget(state.scheduleGroup,'ann_cache_text','');
        const cachedTs = gget(state.scheduleGroup,'ann_cache_ts','');
        const cachedImage = gget(state.scheduleGroup,'ann_cache_image','');
        showText(cachedTopic, cachedText, cachedTs, cachedImage);

        if (window.waitForFirebase) await window.waitForFirebase(1200);
        const data = await window.fbGetAnnouncement(state.scheduleGroup);
        if (data) {
            showText(data.topic, data.text, data.updatedAt, data.imageUrl);
            gset(state.scheduleGroup,'ann_cache_topic', data.topic || '');
            gset(state.scheduleGroup,'ann_cache_text', data.text || '');
            gset(state.scheduleGroup,'ann_cache_ts', data.updatedAt ? data.updatedAt.toString() : '');
            gset(state.scheduleGroup,'ann_cache_image', data.imageUrl || '');
        } else { showText('', '', null, ''); }
    }

    function openEditor() {
        topicInput.value = gget(state.scheduleGroup,'ann_cache_topic','');
        textarea.value = gget(state.scheduleGroup,'ann_cache_text','');
        const cachedImg = gget(state.scheduleGroup,'ann_cache_image','');
        document.getElementById('ann-image-url').value = cachedImg;
        if (cachedImg) { document.getElementById('ann-image-preview').src = cachedImg; document.getElementById('ann-image-preview-wrap').style.display = 'block'; document.getElementById('ann-image-pick-btn').style.display = 'none'; }
        else { document.getElementById('ann-image-preview-wrap').style.display = 'none'; document.getElementById('ann-image-pick-btn').style.display = 'flex'; document.getElementById('ann-image-pick-label').textContent = 'Додати банер з телефону'; }
        passInput.value = '';
        passInput.classList.remove('error');
        editor.classList.add('open');
        document.getElementById('ann-edit-image-btn').style.display = 'flex';
        setTimeout(() => { editor.scrollIntoView({behavior:'smooth',block:'center'}); topicInput.focus(); }, 120);
    }

    function closeEditor() {
        editor.classList.remove('open');
        passInput.value = '';
        passInput.classList.remove('error');
        document.getElementById('ann-edit-image-btn').style.display = 'none';
    }

    historyBtn.addEventListener('click', async () => {
        historyModal.classList.add('active');
        historyList.innerHTML = '<div style="text-align:center; padding:20px; color:var(--text-muted);">Завантаження історії...</div>';

        if (window.waitForFirebase) await window.waitForFirebase(1200);

        const data = await window.fbGetAnnouncement(state.scheduleGroup);
        if(data && data.history && data.history.length > 0) {
            historyList.innerHTML = data.history.map(h => {
                const d = new Date(h.updatedAt);
                const dateStr = d.toLocaleDateString('uk-UA', {day:'numeric',month:'long',year:'numeric'}) + ' о ' + d.toLocaleTimeString('uk-UA', {hour:'2-digit',minute:'2-digit'});
                const imgHtml = h.imageUrl ? `<img src="${h.imageUrl}" class="history-item-img"/>` : '';
                return `<div class="history-item"><div class="history-item-topic">${h.topic||'Оголошення'}</div><div class="history-item-date">${dateStr}</div>${imgHtml}<div class="history-item-text">${h.text}</div></div>`;
            }).join('');
        } else {
            historyList.innerHTML = '<div style="text-align:center; padding:20px; color:var(--text-muted);">Історія порожня</div>';
        }
    });

    closeHistoryBtn.addEventListener('click', () => historyModal.classList.remove('active'));
    historyModal.addEventListener('click', e => { if(e.target === historyModal) historyModal.classList.remove('active'); });

    const IMGBB_KEY = '6311636c1f646d2a42df314a0275efb8';
    const fileInput = document.getElementById('ann-image-file');
    const pickBtn = document.getElementById('ann-image-pick-btn');
    const pickLabel = document.getElementById('ann-image-pick-label');
    const previewWrap = document.getElementById('ann-image-preview-wrap');
    const previewImg = document.getElementById('ann-image-preview');
    const removeBtn = document.getElementById('ann-image-remove');
    const imageUrlInput = document.getElementById('ann-image-url');

    pickBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
        const file = fileInput.files[0]; if (!file) return;
        previewImg.src = URL.createObjectURL(file); previewWrap.style.display = 'block'; pickBtn.style.display = 'none';
        pickLabel.textContent = 'Завантаження...'; pickBtn.style.display = 'flex'; pickBtn.disabled = true;
        previewWrap.style.display = 'block'; pickBtn.style.display = 'none';
        try {
            const formData = new FormData(); formData.append('image', file); formData.append('key', IMGBB_KEY);
            const res = await fetch('https://api.imgbb.com/1/upload', {method:'POST', body:formData});
            const data = await res.json();
            if (data.success) { imageUrlInput.value = data.data.url; previewImg.src = data.data.url; pickLabel.textContent = 'Змінити фото'; pickBtn.style.display = 'flex'; pickBtn.disabled = false; applyBanner(data.data.url); }
            else { throw new Error('ImgBB error'); }
        } catch(e) { alert('Помилка завантаження фото.'); previewWrap.style.display = 'none'; pickBtn.style.display = 'flex'; pickBtn.disabled = false; pickLabel.textContent = 'Додати банер з телефону'; imageUrlInput.value = ''; }
        fileInput.value = '';
    });
    removeBtn.addEventListener('click', () => { imageUrlInput.value = ''; previewImg.src = ''; previewWrap.style.display = 'none'; pickBtn.style.display = 'flex'; pickLabel.textContent = 'Додати банер з телефону'; applyBanner(''); });

    async function saveAnnouncement(clear) {
        const pVal = passInput.value.trim();
        if (pVal && !(await requestSystemStats(pVal).catch(()=>null))?.ok) {
            passInput.classList.add('error');
            setTimeout(()=>passInput.classList.remove('error'),600);
            passInput.focus();
            return;
        }
        const topic = clear ? '' : topicInput.value.trim();
        const text = clear ? '' : textarea.value.trim();
        const imageUrl = clear ? '' : imageUrlInput.value.trim();
        saveBtn.textContent = 'Збереження...'; saveBtn.disabled = true;
        const ok = await window.fbSetAnnouncement(state.scheduleGroup, topic, text, imageUrl, pVal);
        saveBtn.textContent = 'Зберегти'; saveBtn.disabled = false;
        if (ok) {
            const ts = Date.now();
            gset(state.scheduleGroup,'ann_cache_topic', topic);
            gset(state.scheduleGroup,'ann_cache_text', text);
            gset(state.scheduleGroup,'ann_cache_ts', ts.toString());
            gset(state.scheduleGroup,'ann_cache_image', imageUrl);
            gset(state.scheduleGroup,'ann_last_seen', ts.toString());
            showText(topic, text, ts, imageUrl);
            closeEditor();
            if (typeof showGlobalToast === 'function') showGlobalToast(clear ? 'Оголошення очищено' : 'Оголошення опубліковано!', 'success');
        } else {
            if (typeof showGlobalToast === 'function') showGlobalToast('Помилка збереження. Перевір інтернет.', 'error');
            else alert('Помилка збереження. Перевір інтернет.');
        }
    }

    cancelBtn.addEventListener('click', closeEditor);
    saveBtn.addEventListener('click', () => saveAnnouncement(false));
    clearBtn.addEventListener('click', () => { topicInput.value = ''; textarea.value = ''; saveAnnouncement(true); });
    passInput.addEventListener('keydown', e => { if(e.key==='Enter') saveAnnouncement(false); });
    loadAnnouncement();
}
