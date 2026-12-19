function createGroupSearch({ input, results, onPick }) {
    let timer = null, seq = 0;
    const status = (text) => { results.innerHTML = text ? `<div class="group-search-status">${text}</div>` : ''; };
    input.addEventListener('input', () => {
        const q = input.value.trim();
        clearTimeout(timer);
        if (!q) { status(''); return; }
        status('Шукаємо…');
        timer = setTimeout(async () => {
            const my = ++seq;
            const groups = await window.getSuggestionGroups(q);
            if (my !== seq) return;
            if (!groups.length) { status('Нічого не знайдено. Спробуйте, напр. «ФЕП-1»'); return; }
            results.innerHTML = groups.map(g => `<button type="button" class="group-search-item" data-group="${escapeHtml(g)}">${escapeHtml(g)}</button>`).join('');
        }, 250);
    });
    results.addEventListener('click', (e) => {
        const btn = e.target.closest('.group-search-item');
        if (btn) onPick(btn.dataset.group);
    });
}

const SAVED_GROUPS_KEY = 'app_saved_groups_list';

function getSavedGroups() {
    try {
        const raw = storage.get(SAVED_GROUPS_KEY, '');
        let list = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(list)) list = [];
        const hasVisited = storage.get('app_has_visited', '') === '1';
        if (hasVisited && state && state.groupName && !list.includes(state.groupName)) {
            list.unshift(state.groupName);
        }
        return list.filter(Boolean);
    } catch(e) {
        return (state && state.groupName ? [state.groupName] : []).filter(Boolean);
    }
}

function saveSavedGroups(groups) {
    try {
        storage.set(SAVED_GROUPS_KEY, JSON.stringify(groups));
        if (window.CloudSync) window.CloudSync.push();
    } catch(e) {}
}

function addSavedGroup(groupName) {
    if (!groupName) return;
    const list = getSavedGroups();
    if (!list.includes(groupName)) {
        list.push(groupName);
        saveSavedGroups(list);
    }
}

function isGroupConfigured(groupName) {
    if (!groupName) return false;
    const gid = toGroupId(groupName);
    return storage.get(gid + '_configured', '') === '1' || storage.get(gid + '_saved_group', '') !== '';
}

function removeSavedGroup(groupName) {
    let list = getSavedGroups();
    list = list.filter(g => g !== groupName);
    saveSavedGroups(list);

    const gid = toGroupId(groupName);
    storage.remove(gid + '_saved_group');
    storage.remove(gid + '_eng_teacher');
    storage.remove(gid + '_configured');
    storage.remove('local_custom_lessons_' + gid);

    if (list.length === 0) {
        storage.remove(APP_ACTIVE_GROUP_KEY);
        storage.remove('app_has_visited');
        storage.remove(SAVED_GROUPS_KEY);
        storage.remove(APP_SETUP_PENDING_KEY);
        location.reload();
        return;
    }

    if (groupName === state.groupName) {
        const nextGroup = list[0];
        switchGroup(nextGroup);
    } else {
        renderSavedGroupsUI();
    }
}

function renderSavedGroupsUI() {
    if (typeof renderQuickGroupChips === 'function') renderQuickGroupChips();
    const container = document.getElementById('saved-groups-container');
    if (!container) return;
    const groups = getSavedGroups();
    container.innerHTML = groups.map(g => {
        const isActive = g === state.groupName;
        const safeG = escapeHtml(g);
        return `
            <div class="saved-group-chip ${isActive ? 'active' : ''}">
                <button type="button" class="saved-group-select-btn" data-group="${safeG}" title="${isActive ? 'Поточна активна група' : 'Переключитися на ' + safeG}">
                    ${isActive ? '<span class="saved-group-active-dot">✓</span>' : ''}<span>${safeG}</span>
                </button>
                <button type="button" class="saved-group-del-btn" data-del-group="${safeG}" title="Видалити групу ${safeG}">✕</button>
            </div>
        `;
    }).join('');

    container.querySelectorAll('.saved-group-select-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const g = btn.dataset.group;
            if (g && g !== state.groupName) {
                switchGroup(g);
            }
        });
    });

    container.querySelectorAll('.saved-group-del-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const g = btn.dataset.delGroup;
            if (!g) return;
            if (confirm(`Видалити групу ${g} зі збережених?`)) {
                removeSavedGroup(g);
            }
        });
    });
}

async function switchGroup(groupName) {
    if (!groupName) return;
    addSavedGroup(groupName);
    storage.set(APP_ACTIVE_GROUP_KEY, groupName);

    const gid = toGroupId(groupName);
    if (!storage.get(gid + '_saved_group', '')) {
        storage.set(gid + '_saved_group', 'all');
    }
    if (!storage.get(gid + '_configured', '')) {
        storage.set(gid + '_configured', '1');
    }
    storage.remove(APP_SETUP_PENDING_KEY);

    state.scheduleGroup = gid;
    state.groupName = groupName;
    ACTIVE_GROUP_NAME = groupName;
    ACTIVE_GROUP = gid;
    state.group = gget(gid, 'saved_group', 'all');
    state.engTeacher = gget(gid, 'eng_teacher', 'all');
    state.color = gget(gid, 'color', 'blue');

    const titleEl = document.getElementById('app-title');
    if (titleEl) titleEl.textContent = 'Розклад ' + groupName;
    document.title = 'Розклад ' + groupName;
    const hgn = document.getElementById('header-group-name');
    if (hgn) hgn.textContent = groupName;

    applyColor(state.color);
    if (els.groupSelect) els.groupSelect.value = state.group;
    if (typeof populateEngSelect === 'function') populateEngSelect();
    if (typeof renderColorPicker === 'function') renderColorPicker();
    if (typeof renderSavedGroupsUI === 'function') renderSavedGroupsUI();
    if (typeof renderQuickGroupChips === 'function') renderQuickGroupChips();
    if (typeof renderLocalCustomLessons === 'function') renderLocalCustomLessons();
    if (typeof renderAdminCustomLessons === 'function') renderAdminCustomLessons();

    try {
        const uLabel = document.getElementById('user-group-label');
        if (uLabel) uLabel.textContent = groupName;
        const bGroupName = document.getElementById('broadcast-group-name');
        if (bGroupName) bGroupName.textContent = groupName;
    } catch(e) {}

    if (typeof renderProfileBar === 'function') renderProfileBar();
    if (typeof syncProfileBannerUI === 'function') syncProfileBannerUI();
    if (typeof updateStudentCardUI === 'function') updateStudentCardUI();
    if (typeof updateAdminBtnVisibility === 'function') updateAdminBtnVisibility();
    if (typeof haptic === 'function') haptic('selection');

    gSchedule = null;
    gScheduleError = null;
    render();

    try {
        await refreshSchedule();
    } catch(e) {}

    if (typeof loadAdminData === 'function') {
        try { await loadAdminData(); } catch(e) {}
    }

    if (window.CloudSync) window.CloudSync.push();
}

function openQuickGroupModal() {
    const modal = document.getElementById('quick-group-modal');
    if (!modal) return;
    if (typeof haptic === 'function') haptic('selection');
    initQuickGroupModal();
    renderQuickGroupChips();
    const searchInput = document.getElementById('quick-group-search');
    const searchResults = document.getElementById('quick-group-search-results');
    if (searchInput) searchInput.value = '';
    if (searchResults) searchResults.innerHTML = '';
    modal.classList.add('active');
    setTimeout(() => {
        if (searchInput) searchInput.focus();
    }, 120);
}

function closeQuickGroupModal() {
    const modal = document.getElementById('quick-group-modal');
    if (modal) modal.classList.remove('active');
}

function renderQuickGroupChips() {
    const container = document.getElementById('quick-group-saved-chips');
    if (!container) return;
    const groups = typeof getSavedGroups === 'function' ? getSavedGroups() : [];
    if (!groups || groups.length === 0) {
        container.innerHTML = '<span style="font-size:12px;color:var(--text-muted);padding:4px 0;">Немає збережених груп</span>';
        return;
    }
    container.innerHTML = groups.map(g => {
        const isActive = g === state.groupName;
        const safeG = escapeHtml(g);
        return `
            <button type="button" class="quick-group-chip-btn ${isActive ? 'active' : ''}" data-group="${safeG}" title="${isActive ? 'Поточна активна група' : 'Перемкнутися на ' + safeG}">
                ${isActive ? '<span style="font-weight:900;">✓</span>' : ''}<span>${safeG}</span>
            </button>
        `;
    }).join('');

    container.querySelectorAll('.quick-group-chip-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const g = btn.dataset.group;
            if (g) {
                closeQuickGroupModal();
                if (g !== state.groupName) {
                    switchGroup(g);
                }
            }
        });
    });
}

function initQuickGroupModal() {
    const modal = document.getElementById('quick-group-modal');
    if (!modal || modal._inited) return;
    modal._inited = true;

    const closeBtn = document.getElementById('close-quick-group');
    if (closeBtn) closeBtn.addEventListener('click', closeQuickGroupModal);

    modal.addEventListener('click', (e) => {
        if (e.target === modal) closeQuickGroupModal();
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && modal.classList.contains('active')) {
            closeQuickGroupModal();
        }
    });

    const headerChip = document.getElementById('header-group-chip');
    if (headerChip && !headerChip._quickBound) {
        headerChip._quickBound = true;
        headerChip.addEventListener('click', openQuickGroupModal);
    }

    const searchInput = document.getElementById('quick-group-search');
    const searchResults = document.getElementById('quick-group-search-results');
    if (searchInput && searchResults && typeof createGroupSearch === 'function') {
        createGroupSearch({
            input: searchInput,
            results: searchResults,
            onPick: (picked) => {
                closeQuickGroupModal();
                switchGroup(picked);
            }
        });

        searchInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                const firstResult = searchResults.querySelector('.group-search-item');
                if (firstResult && firstResult.dataset.group) {
                    closeQuickGroupModal();
                    switchGroup(firstResult.dataset.group);
                } else {
                    const val = searchInput.value.trim().toUpperCase();
                    if (val) {
                        closeQuickGroupModal();
                        switchGroup(val);
                    }
                }
            }
        });
    }
}

function openBotQrModal() {
    const modal = document.getElementById('bot-qr-modal');
    if (modal) {
        modal.classList.add('active');
        if (typeof haptic === 'function') haptic('light');
    }
}

function closeBotQrModal() {
    const modal = document.getElementById('bot-qr-modal');
    if (modal) {
        modal.classList.remove('active');
        if (typeof haptic === 'function') haptic('selection');
    }
}

function initBotQrModal() {
    const logo = document.getElementById('site-logo') || document.querySelector('.site-logo');
    const modal = document.getElementById('bot-qr-modal');
    const closeBtn = document.getElementById('close-bot-qr-modal');
    const copyBtn = document.getElementById('btn-copy-bot-qr-link');
    const copyIcon = document.getElementById('copy-bot-qr-icon');
    const copyText = document.getElementById('copy-bot-qr-text');

    if (logo && !logo._qrInited) {
        logo._qrInited = true;
        logo.addEventListener('click', (e) => {
            e.stopPropagation();
            openBotQrModal();
        });
        logo.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openBotQrModal();
            }
        });
    }

    if (closeBtn && !closeBtn._qrInited) {
        closeBtn._qrInited = true;
        closeBtn.addEventListener('click', closeBotQrModal);
    }

    if (modal && !modal._qrInited) {
        modal._qrInited = true;
        modal.addEventListener('click', (e) => {
            if (e.target === modal) closeBotQrModal();
        });
    }

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && modal && modal.classList.contains('active')) {
            closeBotQrModal();
        }
    });

    if (copyBtn && !copyBtn._qrInited) {
        copyBtn._qrInited = true;
        copyBtn.addEventListener('click', async () => {
            const botUrl = 'https://t.me/schedapp_bot';
            try {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    await navigator.clipboard.writeText(botUrl);
                } else {
                    const ta = document.createElement('textarea');
                    ta.value = botUrl;
                    ta.style.position = 'fixed';
                    ta.style.opacity = '0';
                    document.body.appendChild(ta);
                    ta.focus();
                    ta.select();
                    document.execCommand('copy');
                    document.body.removeChild(ta);
                }
                if (typeof haptic === 'function') haptic('success');
                if (copyIcon) copyIcon.textContent = '✓';
                if (copyText) copyText.textContent = 'Скопійовано!';
                copyBtn.style.borderColor = 'var(--accent-green)';
                setTimeout(() => {
                    if (copyIcon) copyIcon.textContent = '📋';
                    if (copyText) copyText.textContent = 'Скопіювати';
                    copyBtn.style.borderColor = '';
                }, 2000);
            } catch (err) {
                if (typeof haptic === 'function') haptic('selection');
                prompt('Скопіюйте посилання на бота:', botUrl);
            }
        });
    }
}

function initGroupPicker() {
    renderSavedGroupsUI();
    renderLocalCustomLessons();
    initCustomLessonsUI();
    initQuickGroupModal();
    initBotQrModal();
    const input = document.getElementById('settings-group-search');
    const results = document.getElementById('settings-group-results');
    if (input && results) {
        createGroupSearch({
            input,
            results,
            onPick: (picked) => {
                input.value = '';
                results.innerHTML = '';
                addSavedGroup(picked);
                switchGroup(picked);
            }
        });
    }

    const grpLabel = document.getElementById('user-group-label');
    if (grpLabel) {
        grpLabel.style.cursor = 'pointer';
        grpLabel.title = 'Натисніть для вибору іншої групи';
        grpLabel.addEventListener('click', () => {
            openQuickGroupModal();
        });
    }
}

function initWelcomeModal() {
    const modal = document.getElementById('welcome-modal');
    if (!modal) return;
    const hasVisited = storage.get('app_has_visited', '');
    const setupPending = storage.get(APP_SETUP_PENDING_KEY, '') === '1';
    if (hasVisited && !setupPending) { modal.style.display = 'none'; return; }
    modal.style.display = 'flex';

    const inner = document.getElementById('welcome-inner');
    const stepEls = {
        group: document.getElementById('welcome-step-group'),
        loading: document.getElementById('welcome-step-loading'),
        sub: document.getElementById('welcome-step-sub'),
        eng: document.getElementById('welcome-step-eng'),
    };
    const dotsWrap = document.getElementById('welcome-dots');
    const searchInput = document.getElementById('wlc-group-search');
    const searchResults = document.getElementById('wlc-group-results');
    const engList = document.getElementById('wlc-eng-list');

    let chosenGroup = setupPending ? state.groupName : null;
    let chosenSub = 'all';
    let plan = setupPending ? [] : ['group'];
    let planIdx = setupPending ? -1 : 0;
    let visible = setupPending ? 'loading' : 'group';

    function renderDots() {
        dotsWrap.innerHTML = plan.map((_, i) => `<div style="width:${i === planIdx ? 20 : 7}px;height:7px;border-radius:4px;background:${i === planIdx ? 'var(--primary)' : 'var(--border)'};transition:all 0.3s ease;"></div>`).join('');
    }

    function showStep(name) {
        const current = stepEls[visible], next = stepEls[name];
        if (current === next) return;
        current.style.transition = 'all 0.22s ease';
        current.style.opacity = '0';
        current.style.transform = 'translateX(-28px)';
        setTimeout(() => {
            current.style.display = 'none';
            current.style.transition = ''; current.style.opacity = ''; current.style.transform = '';
            next.style.display = 'block'; next.style.opacity = '0'; next.style.transform = 'translateX(28px)'; next.style.transition = '';
            requestAnimationFrame(() => requestAnimationFrame(() => {
                next.style.transition = 'all 0.22s ease'; next.style.opacity = '1'; next.style.transform = 'translateX(0)';
            }));
            visible = name;
            renderDots();
        }, 220);
    }

    function goNext() {
        planIdx++;
        if (planIdx >= plan.length) { finishSetup('all'); return; }
        showStep(plan[planIdx]);
    }

    function renderEngButtons(teachers) {
        engList.innerHTML = teachers.map(t => `<button type="button" class="wlc-eng-btn" data-eng="${t.replace(/"/g, '&quot;')}" style="padding:13px 16px;border-radius:13px;border:2px solid var(--border);background:var(--bg-body);color:var(--text-main);font-size:14px;font-weight:600;cursor:pointer;transition:all 0.18s;text-align:left;width:100%;">${shortTeacher(t)}</button>`).join('')
            + `<button type="button" class="wlc-eng-btn" data-eng="all" style="padding:13px 16px;border-radius:13px;border:2px solid var(--border);background:var(--bg-body);color:var(--text-muted);font-size:13px;font-weight:600;cursor:pointer;transition:all 0.18s;text-align:left;width:100%;">👥 Не знаю / показати всіх</button>`;
        engList.querySelectorAll('.wlc-eng-btn').forEach(btn => addHover(btn, 'var(--primary)', 'var(--bg-blue)'));
    }


    async function loadGroupAndContinue(groupName) {
        chosenGroup = groupName;
        document.getElementById('welcome-loading-text').textContent = groupName;
        showStep('loading');
        let info;
        try {
            info = normalizeSchedule(await fetchGroupSchedule(groupName));
        } catch (e) {
            if (setupPending) { finishSetup('all'); return; }
            showStep('group');
            searchInput.disabled = false;
            searchResults.innerHTML = '<div class="group-search-status">😕 Не вдалося завантажити розклад. Спробуйте ще раз.</div>';
            return;
        }
        plan = plan.slice(0, planIdx + 1);
        if (info.hasSubgroups) plan.push('sub');
        if (info.engTeachers.length) { renderEngButtons(info.engTeachers); plan.push('eng'); }
        goNext();
    }

    function finishSetup(engValue) {
        saveSavedGroups([chosenGroup]);
        const gid = toGroupId(chosenGroup);
        storage.set(APP_ACTIVE_GROUP_KEY, chosenGroup);
        storage.set(gid + '_saved_group', chosenSub);
        storage.set(gid + '_eng_teacher', engValue);
        storage.set(gid + '_configured', '1');
        storage.set('app_has_visited', '1');
        storage.remove(APP_SETUP_PENDING_KEY);
        inner.style.transition = 'all 0.3s ease';
        inner.style.opacity = '0';
        inner.style.transform = 'scale(0.94)';
        setTimeout(() => {
            modal.style.display = 'none';
            if (typeof switchGroup === 'function') {
                switchGroup(chosenGroup);
            } else {
                location.reload();
            }
        }, 310);
    }

    function addHover(btn, borderColor, bgColor) {
        btn.addEventListener('mouseenter', () => { btn.style.borderColor = borderColor; if(bgColor) btn.style.background = bgColor; btn.style.transform = 'translateY(-1px)'; });
        btn.addEventListener('mouseleave', () => { btn.style.borderColor = 'var(--border)'; if(bgColor) btn.style.background = 'var(--bg-body)'; btn.style.transform = ''; });
    }


    createGroupSearch({ input: searchInput, results: searchResults, onPick: (g) => { searchInput.disabled = true; loadGroupAndContinue(g); } });


    modal.querySelectorAll('.wlc-sub-btn').forEach(btn => {
        addHover(btn, 'var(--primary)', null);
        btn.addEventListener('click', () => { chosenSub = btn.dataset.sub; goNext(); });
    });


    engList.addEventListener('click', (e) => {
        const btn = e.target.closest('.wlc-eng-btn');
        if (btn) finishSetup(btn.dataset.eng);
    });

    Object.values(stepEls).forEach(el => { el.style.display = 'none'; });
    stepEls[visible].style.display = 'block';
    renderDots();
    if (setupPending) loadGroupAndContinue(chosenGroup);
    else setTimeout(() => searchInput.focus(), 350);
}
