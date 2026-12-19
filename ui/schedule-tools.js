function getIcalUrl(protocol = 'https') {
    const workerBase = ('https://telegram2.korglosa.workers.dev').replace(/\/$/, '');
    const grp = state.groupName || ACTIVE_GROUP_NAME || 'ФЕП-13с';
    const sub = state.group || 'all';
    const eng = state.engTeacher || 'all';
    const qs = new URLSearchParams({ group: grp, sub, eng }).toString();
    const full = `${workerBase}/ical?${qs}`;
    if (protocol === 'webcal') {
        return full.replace(/^https?:\/\//i, 'webcal://');
    }
    return full;
}

function initIcalExportUI() {
    const subBtn = document.getElementById('btn-subscribe-ical');
    const copyBtn = document.getElementById('btn-copy-ical');
    const copyTxt = document.getElementById('copy-ical-text');
    if (subBtn && !subBtn._bound) {
        subBtn._bound = true;
        subBtn.addEventListener('click', () => {
            haptic('impact');
            const webcalUrl = getIcalUrl('webcal');
            window.location.href = webcalUrl;
            showGlobalToast('Відкриваємо підписку в Календарі…', '📅', 3000, 'info');
        });
    }
    if (copyBtn && !copyBtn._bound) {
        copyBtn._bound = true;
        copyBtn.addEventListener('click', async () => {
            const url = getIcalUrl('https');
            try {
                await navigator.clipboard.writeText(url);
                haptic('success');
                if (copyTxt) copyTxt.textContent = '✓ Скопійовано';
                showGlobalToast('Посилання .ics скопійовано для Google/Apple Calendar!', '📋', 3200, 'success');
                setTimeout(() => { if (copyTxt) copyTxt.textContent = '📋 Посилання'; }, 2000);
            } catch(e) {
                prompt('Скопіюйте посилання для підписки в Календарі:', url);
            }
        });
    }
}

function initScheduleSwipeGestures() {
    const container = document.getElementById('page-schedule');
    if (!container || container._swipeBound) return;
    container._swipeBound = true;
    let sx = 0, sy = 0, tracking = false;
    container.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) return;
        if (e.target.closest('input, select, textarea, .days-nav')) return;
        sx = e.touches[0].clientX;
        sy = e.touches[0].clientY;
        tracking = true;
    }, { passive: true });
    container.addEventListener('touchend', (e) => {
        if (!tracking || !e.changedTouches.length) return;
        tracking = false;
        const dx = e.changedTouches[0].clientX - sx;
        const dy = e.changedTouches[0].clientY - sy;
        if (Math.abs(dx) > 68 && Math.abs(dx) > Math.abs(dy) * 1.8) {
            const tabsOrder = isExamsTabVisible()
                ? ['today', 'tomorrow', 'exams', 'this_week', 'next_week']
                : ['today', 'tomorrow', 'this_week', 'next_week'];
            const curIdx = tabsOrder.indexOf(state.tab);
            if (curIdx === -1) return;
            const nextIdx = dx < 0 ? curIdx + 1 : curIdx - 1;
            if (nextIdx >= 0 && nextIdx < tabsOrder.length) {
                state.tab = tabsOrder[nextIdx];
                haptic('selection');
                render();
            }
        }
    }, { passive: true });
}

function initTeacherScheduleLookup() {
    const modal = document.getElementById('teacher-schedule-modal');
    const closeBtn = document.getElementById('close-teacher-modal');
    const nameEl = document.getElementById('teacher-modal-name');
    const subEl = document.getElementById('teacher-modal-sub');
    const bodyEl = document.getElementById('teacher-modal-body');
    if (!modal || modal._bound) return;
    modal._bound = true;

    const close = () => { modal.classList.remove('active'); };
    if (closeBtn) closeBtn.addEventListener('click', close);
    modal.addEventListener('click', (e) => { if (e.target === modal) close(); });

    document.getElementById('schedule-container')?.addEventListener('click', async (e) => {
        const trigger = e.target.closest('[data-teacher-lookup]');
        if (!trigger) return;
        const rawTeacher = trigger.dataset.teacherLookup || '';
        if (!rawTeacher) return;
        haptic('light');
        if (nameEl) nameEl.textContent = rawTeacher;
        if (subEl) subEl.textContent = 'Пошук розкладу у Деканаті ЛНУ…';
        if (bodyEl) bodyEl.innerHTML = '<div style="text-align:center;padding:32px 16px;"><div class="grades-spinner-large"></div><div style="margin-top:12px;font-size:13px;color:var(--text-muted);font-weight:600;">Завантажуємо пари викладача…</div></div>';
        modal.classList.add('active');

        try {
            const workerBase = 'https://telegram2.korglosa.workers.dev';
            const res = await fetch(`${workerBase}/teacher-schedule?teacher=${encodeURIComponent(rawTeacher)}`, {
                signal: AbortSignal.timeout(7500)
            });
            const data = await res.json();
            if (!res.ok || !data.days) throw new Error(data.error || 'Не вдалося завантажити розклад');
            if (data.teacher && nameEl) nameEl.textContent = data.teacher;
            if (subEl) subEl.textContent = data.from && data.to ? `Період: ${data.from} – ${data.to}` : 'Розклад викладача';

            const activeDays = (data.days || []).filter(d => (d.slots || []).some(s => s.lessons && s.lessons.length > 0));
            if (!activeDays.length) {
                bodyEl.innerHTML = '<div style="text-align:center;padding:28px 16px;color:var(--text-muted);font-size:13.5px;">📭 У розкладі Деканату на ці 2 тижні пар цього викладача не знайдено.</div>';
                return;
            }
            const todayStr = formatDate(getKyivDate());
            bodyEl.innerHTML = activeDays.map(d => {
                const isToday = d.date === todayStr;
                const lessonsHtml = (d.slots || []).filter(s => s.lessons && s.lessons.length).map(s =>
                    s.lessons.map(l => `
                        <div style="display:flex;gap:12px;padding:10px 12px;border-radius:12px;background:var(--bg-body);border:1px solid var(--border);margin-top:7px;">
                            <div style="min-width:48px;font-weight:800;font-size:13px;color:var(--primary);line-height:1.3;">
                                <div>${escapeHtml(s.start)}</div>
                                <div style="font-size:11px;color:var(--text-muted);font-weight:600;">${escapeHtml(s.end)}</div>
                            </div>
                            <div style="flex:1;min-width:0;">
                                <div style="font-size:13.5px;font-weight:700;color:var(--text-main);line-height:1.3;">${escapeHtml(l.subject)}</div>
                                <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:4px;font-size:11.5px;color:var(--text-muted);font-weight:600;">
                                    ${l.type ? `<span style="color:var(--accent-purple);">${escapeHtml(l.type)}</span>` : ''}
                                    ${l.groupInfo ? `<span>👥 ${escapeHtml(l.groupInfo)}</span>` : ''}
                                    ${l.room ? `<span style="color:var(--accent-green);">🚪 ауд. ${escapeHtml(l.room)}</span>` : ''}
                                </div>
                            </div>
                        </div>
                    `).join('')
                ).join('');
                return `
                    <div style="margin-bottom:14px;">
                        <div style="display:flex;align-items:center;justify-content:space-between;font-size:13px;font-weight:800;color:${isToday ? 'var(--primary)' : 'var(--text-main)'};padding-bottom:4px;border-bottom:1px solid var(--border);">
                            <span>${isToday ? '🟢 Сьогодні · ' : ''}${escapeHtml(d.weekday)}, ${escapeHtml(d.date)}</span>
                        </div>
                        ${lessonsHtml}
                    </div>
                `;
            }).join('');
        } catch(err) {
            if (bodyEl) bodyEl.innerHTML = `<div style="text-align:center;padding:26px 14px;color:var(--text-muted);font-size:13px;">⚠️ ${escapeHtml(err.message || 'Сервер Деканату тимчасово не відповідає')}</div>`;
        }
    });
}

let selectedStarsAmount = 5;

function initStarsDonationUI() {
    const tierBtns = document.querySelectorAll('.stars-tier-btn');
    const donateBtn = document.getElementById('btn-donate-stars');
    const noticeEl = document.getElementById('stars-donate-notice');
    if (!tierBtns.length || !donateBtn || donateBtn._inited) return;
    donateBtn._inited = true;

    tierBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            tierBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            selectedStarsAmount = Number(btn.dataset.stars) || 5;
            donateBtn.innerHTML = `<span>⭐️ Підтримати (${selectedStarsAmount} Stars)</span>`;
            if (noticeEl) noticeEl.style.display = 'none';
        });
    });

    donateBtn.onclick = async () => {
        const workerBase = 'https://telegram2.korglosa.workers.dev';
        const tg = window.Telegram && window.Telegram.WebApp;

        donateBtn.innerHTML = '<span>⏳ Створення рахунку...</span>';
        donateBtn.disabled = true;

        let tgUid = null;
        if (tg?.initDataUnsafe?.user?.id) tgUid = String(tg.initDataUnsafe.user.id);
        else {
            try {
                const c = JSON.parse(localStorage.getItem('tg_user_cache') || 'null');
                if (c?.id) tgUid = String(c.id);
            } catch(e) {}
        }

        try {
            const res = await fetch(`${workerBase}/create-stars-invoice`, {
                method: 'POST',
                headers: getClientAuthHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ stars: selectedStarsAmount, uid: tgUid })
            });
            const data = await res.json();
            donateBtn.disabled = false;
            donateBtn.innerHTML = `<span>⭐️ Підтримати (${selectedStarsAmount} Stars)</span>`;

            if (data.ok && data.invoiceLink) {
                if (tg && typeof tg.openInvoice === 'function') {
                    tg.openInvoice(data.invoiceLink, (status) => {
                        if (status === 'paid') {
                            if (noticeEl) {
                                noticeEl.textContent = '🎉 Дякуємо за підтримку! Ви додані на Дошку пошани.';
                                noticeEl.style.color = 'var(--accent-green)';
                                noticeEl.style.display = 'block';
                            }
                            setTimeout(loadDonationsLeaderboard, 1200);
                        }
                    });
                } else {
                    window.open(data.invoiceLink, '_blank');
                }
            } else {
                window.open(`https://t.me/schedapp_bot?start=donate_${selectedStarsAmount}`, '_blank');
            }
        } catch(e) {
            donateBtn.disabled = false;
            donateBtn.innerHTML = `<span>⭐️ Підтримати (${selectedStarsAmount} Stars)</span>`;
            window.open(`https://t.me/schedapp_bot?start=donate_${selectedStarsAmount}`, '_blank');
        }
    };
}

async function loadDonationsLeaderboard() {
    const listEl = document.getElementById('stars-leaderboard-list');
    if (!listEl) return;
    const workerBase = 'https://telegram2.korglosa.workers.dev';

    try {
        const res = await fetch(`${workerBase}/donations`);
        const data = await res.json();
        const donors = data.donors || [];

        if (!donors.length) {
            listEl.innerHTML = '<div style="text-align:center;padding:12px;color:var(--text-muted);font-size:12px;">Поки що немає меценатів. Будь першим! ⭐️</div>';
            return;
        }

        listEl.innerHTML = donors.map((d, i) => {
            const rankEmoji = i === 0 ? '👑' : i === 1 ? '🥈' : i === 2 ? '🥉' : '⭐️';
            return `
                <div class="stars-donor-item">
                    <div class="stars-donor-info">
                        <div class="stars-donor-avatar">${rankEmoji}</div>
                        <div class="stars-donor-text">
                            <div class="stars-donor-name">${escapeHtml(d.name || 'Студент')}</div>
                            <div class="stars-donor-meta">${d.group ? `${escapeHtml(d.group)} · ` : ''}${escapeHtml(d.badge || 'Меценат')}</div>
                        </div>
                    </div>
                    <div class="stars-donor-amount">${Number(d.stars) || 0} ⭐️</div>
                </div>
            `;
        }).join('');
    } catch(e) {
        listEl.innerHTML = '<div style="text-align:center;padding:12px;color:var(--text-muted);font-size:12px;">Не вдалося завантажити Дошку пошани</div>';
    }
}
