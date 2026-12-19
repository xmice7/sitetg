// Loaded only when the admin opens the Student Journal modal.

export function formatExactKyivTime(ts) {
    if (!ts) return '';
    try {
        const d = new Date(Number(ts));
        if (Number.isNaN(d.getTime())) return '';
        const parts = new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Europe/Kyiv',
            day: '2-digit',
            month: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        }).formatToParts(d);
        const get = type => parts.find(p => p.type === type)?.value || '';
        const hh = get('hour') === '24' ? '00' : get('hour');
        return `${get('day')}.${get('month')} ${hh}:${get('minute')}`;
    } catch {
        return '';
    }
}

function getUserPrimaryLabel(u) {
    if (!u) return 'Студент';
    return (u.studentName || u.name || (u.username ? `@${u.username}` : '') || `ID ${u.userId}`).trim();
}

function buildOptionLabel(u) {
    const primary = getUserPrimaryLabel(u);
    const parts = [primary];
    if (u.group) parts.push(`· ${u.group}`);
    else if (u.username && !primary.includes(u.username)) parts.push(`(@${u.username})`);
    if (u.average) parts.push(`(${u.average})`);
    return parts.join(' ');
}

export function createAdminJournalController(modal, deps) {
    const el = id => modal.querySelector(`#${id}`);

    const countEl = el('admin-journal-count');
    const toggleListBtn = el('admin-journal-toggle-list');
    const reloadUsersBtn = el('admin-journal-reload-users');
    const userSearchInput = el('admin-journal-user-search');
    const userSearchClear = el('admin-journal-user-search-clear');
    const userSelect = el('admin-journal-user-select');
    const prevUserBtn = el('admin-journal-prev-user');
    const nextUserBtn = el('admin-journal-next-user');
    const userListEl = el('admin-journal-user-list');

    const errorEl = el('admin-journal-error');
    const loadingView = el('admin-journal-loading');
    const emptyView = el('admin-journal-empty');
    const dashboardView = el('admin-journal-dashboard');

    const studentAvatarEl = el('admin-journal-student-avatar');
    const studentNameEl = el('admin-journal-student-name');
    const studentTgMetaEl = el('admin-journal-tg-meta');
    const studentGroupEl = el('admin-journal-student-group');
    const paymentPill = el('admin-journal-payment-pill');
    const refreshBtn = el('admin-journal-refresh');
    const statGpaEl = el('admin-journal-stat-gpa');
    const statCountEl = el('admin-journal-stat-count');
    const statAbsencesEl = el('admin-journal-stat-absences');
    const statSyncEl = el('admin-journal-stat-sync');
    const offlineBanner = el('admin-journal-offline-banner');

    const searchWrap = el('admin-journal-search-wrap');
    const searchInput = el('admin-journal-search-input');
    const searchClear = el('admin-journal-search-clear');

    const legendBtn = el('admin-journal-legend-btn');
    const expandAllBtn = el('admin-journal-expand-all');
    const syncExactPill = el('admin-journal-sync-exact');

    const absencesCard = el('admin-journal-absences-card');
    const absencesSummary = el('admin-journal-absences-summary');
    const absencesChartWrap = el('admin-journal-absences-chart-wrap');
    const absencesCanvas = el('admin-journal-absences-canvas');
    const absencesEmpty = el('admin-journal-absences-empty');
    const btnAbsMonth = el('admin-journal-absences-month');
    const btnAbsWeek = el('admin-journal-absences-week');

    const subjectsListEl = el('admin-journal-subjects-list');

    const dossierCard = el('admin-journal-dossier-card');
    const dossierToggle = el('admin-journal-dossier-toggle');
    const dossierUni = el('admin-journal-dossier-uni');
    const dossierFaculty = el('admin-journal-dossier-faculty');
    const dossierSpecialty = el('admin-journal-dossier-specialty');
    const dossierCourse = el('admin-journal-dossier-course');
    const dossierDegree = el('admin-journal-dossier-degree');
    const dossierStudyForm = el('admin-journal-dossier-study-form');
    const dossierPayment = el('admin-journal-dossier-payment');
    const dossierTerm = el('admin-journal-dossier-term');
    const dossierOrder = el('admin-journal-dossier-order');
    const dossierGradDate = el('admin-journal-dossier-grad-date');
    const dossierTimelineBar = el('admin-journal-dossier-timeline-bar');
    const dossierStartYear = el('admin-journal-dossier-start-year');
    const dossierProgressText = el('admin-journal-dossier-progress-text');
    const dossierEndYear = el('admin-journal-dossier-end-year');

    // In-memory state only — never persist another student's grades in localStorage.
    let users = [];
    let filteredUsers = [];
    let selectedUserId = '';
    let hasLoadedUsers = false;
    let isLoadingUsers = false;
    const journalCache = new Map();
    let absencesPeriod = 'month';
    let absencesAnalytics = null;
    let absencesChart = null;
    let allExpanded = false;
    let listVisible = true;
    let lastRenderedSubjectsHash = '';
    let activeFetchId = 0;

    function clearError() {
        if (!errorEl) return;
        errorEl.textContent = '';
        errorEl.style.display = 'none';
    }

    function showError(msg) {
        if (!errorEl) return;
        errorEl.textContent = msg;
        errorEl.style.display = 'block';
    }

    function showView(view) {
        if (loadingView) loadingView.style.display = view === 'loading' ? 'block' : 'none';
        if (emptyView) emptyView.style.display = view === 'empty' ? 'block' : 'none';
        if (dashboardView) dashboardView.style.display = view === 'dashboard' ? 'block' : 'none';
    }

    function clearAllStudentData(message) {
        users = [];
        filteredUsers = [];
        selectedUserId = '';
        hasLoadedUsers = false;
        journalCache.clear();
        absencesAnalytics = null;
        lastRenderedSubjectsHash = '';
        if (absencesChart) {
            absencesChart.destroy();
            absencesChart = null;
        }
        if (subjectsListEl) subjectsListEl.replaceChildren();
        if (userListEl) userListEl.replaceChildren();
        if (userSelect) userSelect.replaceChildren();
        if (countEl) countEl.textContent = '0 підключено';
        showView('empty');
        if (message) showError(message);
    }

    function updateListVisibility() {
        if (userListEl) {
            userListEl.style.display = listVisible && filteredUsers.length > 0 ? 'flex' : 'none';
        }
        if (toggleListBtn) {
            toggleListBtn.textContent = listVisible ? 'Сховати' : 'Список';
            toggleListBtn.setAttribute('aria-expanded', String(listVisible));
        }
    }

    function updatePrevNextState() {
        const idx = filteredUsers.findIndex(u => String(u.userId) === String(selectedUserId));
        if (prevUserBtn) prevUserBtn.disabled = filteredUsers.length === 0 || idx <= 0;
        if (nextUserBtn) nextUserBtn.disabled = filteredUsers.length === 0 || idx === -1 || idx >= filteredUsers.length - 1;
    }

    function renderSelect() {
        if (!userSelect) return;
        userSelect.replaceChildren();

        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = filteredUsers.length
            ? '— Оберіть користувача —'
            : (users.length ? 'Нікого не знайдено за пошуком' : 'Немає підключених користувачів');
        userSelect.appendChild(placeholder);

        for (const u of filteredUsers) {
            const opt = document.createElement('option');
            opt.value = String(u.userId);
            opt.textContent = buildOptionLabel(u);
            if (String(u.userId) === String(selectedUserId)) opt.selected = true;
            userSelect.appendChild(opt);
        }
        userSelect.disabled = filteredUsers.length === 0;
        updatePrevNextState();
    }

    function createAvatarNode(name, photoUrl, className) {
        const node = document.createElement('div');
        node.className = className;
        const initials = deps.getStudentInitials(name || 'Студент');
        const applyFallback = () => {
            node.replaceChildren();
            node.textContent = initials;
            node.style.fontSize = initials === '🎓' ? '17px' : '13px';
        };
        if (photoUrl && /^https?:\/\//i.test(photoUrl)) {
            const img = document.createElement('img');
            img.src = photoUrl;
            img.alt = '';
            img.loading = 'lazy';
            img.referrerPolicy = 'no-referrer';
            img.onerror = applyFallback;
            node.appendChild(img);
        } else {
            applyFallback();
        }
        return node;
    }

    function renderUserList() {
        if (!userListEl) return;
        userListEl.replaceChildren();

        for (const u of filteredUsers) {
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'admin-journal-user-item' + (String(u.userId) === String(selectedUserId) ? ' selected' : '');

            const primary = getUserPrimaryLabel(u);
            item.appendChild(createAvatarNode(primary, u.photo_url, 'admin-journal-user-avatar'));

            const info = document.createElement('div');
            info.className = 'admin-journal-user-info';

            const nameEl = document.createElement('div');
            nameEl.className = 'admin-journal-user-name';
            nameEl.textContent = primary;
            info.appendChild(nameEl);

            const metaEl = document.createElement('div');
            metaEl.className = 'admin-journal-user-meta';
            const metaParts = [];
            if (u.group) metaParts.push(u.group);
            if (u.username) metaParts.push(`@${u.username}`);
            if (!u.group && !u.username) metaParts.push(`ID: ${u.userId}`);
            metaEl.textContent = metaParts.join(' · ');
            info.appendChild(metaEl);

            item.appendChild(info);

            const right = document.createElement('div');
            right.className = 'admin-journal-user-right';
            if (u.average) {
                const score = document.createElement('span');
                score.className = 'admin-journal-user-score';
                score.textContent = String(u.average);
                right.appendChild(score);
            }
            if (u.lastSync) {
                const syncEl = document.createElement('span');
                syncEl.className = 'admin-journal-user-sync';
                syncEl.textContent = deps.formatRelativeSyncTime(u.lastSync);
                right.appendChild(syncEl);
            }
            item.appendChild(right);

            item.addEventListener('click', () => {
                deps.haptic('selection');
                selectUser(String(u.userId), { collapseList: true });
            });

            userListEl.appendChild(item);
        }

        updateListVisibility();
    }

    function applyUserFilter(query) {
        const q = String(query || '').trim().toLowerCase();
        if (userSearchClear) userSearchClear.style.display = q ? 'block' : 'none';
        if (!q) {
            filteredUsers = [...users];
        } else {
            filteredUsers = users.filter(u => {
                const hay = [
                    u.studentName,
                    u.name,
                    u.username ? `@${u.username}` : '',
                    u.group,
                    u.userId
                ].filter(Boolean).join(' ').toLowerCase();
                return hay.includes(q);
            });
        }
        renderSelect();
        renderUserList();
    }

    async function loadUsers(forceRefresh = false) {
        if (!deps.isUserAdmin()) {
            clearAllStudentData('Потрібен вхід адміністратора');
            return;
        }
        if (isLoadingUsers) return;
        isLoadingUsers = true;
        clearError();
        if (reloadUsersBtn) reloadUsersBtn.classList.add('spinning');
        if (countEl && !hasLoadedUsers) countEl.textContent = 'Завантаження…';

        try {
            const res = await deps.requestAdminJournal(forceRefresh ? 'refresh=1' : '');
            if (res.status === 403 || res.status === 401) {
                clearAllStudentData('Потрібен вхід адміністратора');
                return;
            }
            const json = await res.json().catch(() => null);
            if (!res.ok || !json?.ok) {
                throw new Error(json?.error || 'Не вдалося завантажити список користувачів');
            }
            users = Array.isArray(json.users) ? json.users : [];
            hasLoadedUsers = true;
            if (countEl) countEl.textContent = `${users.length} підключено`;
            applyUserFilter(userSearchInput ? userSearchInput.value : '');

            if (!selectedUserId) {
                showView('empty');
            }
        } catch (err) {
            showError(err?.message || 'Помилка завантаження списку користувачів');
            if (!selectedUserId) showView('empty');
            if (countEl && !hasLoadedUsers) countEl.textContent = 'Помилка';
        } finally {
            isLoadingUsers = false;
            if (reloadUsersBtn) reloadUsersBtn.classList.remove('spinning');
        }
    }

    function filterSubjects(query) {
        const q = String(query || '').trim().toLowerCase();
        if (searchClear) searchClear.style.display = q ? 'block' : 'none';
        if (!subjectsListEl) return;
        const cards = subjectsListEl.querySelectorAll('.subject-grade-card');
        let visibleCount = 0;
        cards.forEach(card => {
            const text = (card.textContent || '').toLowerCase();
            if (!q || text.includes(q)) {
                card.style.display = '';
                visibleCount++;
            } else {
                card.style.display = 'none';
            }
        });

        let noResultEl = modal.querySelector('#admin-journal-no-search-results');
        if (visibleCount === 0 && cards.length > 0) {
            if (!noResultEl) {
                noResultEl = document.createElement('div');
                noResultEl.id = 'admin-journal-no-search-results';
                noResultEl.style.textAlign = 'center';
                noResultEl.style.padding = '30px 15px';
                noResultEl.style.color = 'var(--text-muted)';
                noResultEl.style.fontSize = '13px';
                subjectsListEl.appendChild(noResultEl);
            }
            noResultEl.textContent = `Дисциплін за запитом «${query}» не знайдено`;
            noResultEl.style.display = 'block';
        } else if (noResultEl) {
            noResultEl.style.display = 'none';
        }
    }

    function syncExpandAllButton() {
        if (!expandAllBtn) return;
        expandAllBtn.textContent = allExpanded ? '📁 Згорнути всі' : '📂 Розгорнути всі';
    }

    async function renderAbsencesChart(analytics, period = 'month') {
        if (!absencesCard || !absencesCanvas) return;
        absencesCard.style.display = 'block';

        const total = (analytics && analytics.totalAbsences) || 0;
        if (absencesSummary) {
            absencesSummary.textContent = `${total} ${deps.pluralizeAbsences(total)} за семестр`;
        }

        if (total === 0) {
            if (absencesChartWrap) absencesChartWrap.style.display = 'none';
            if (absencesEmpty) absencesEmpty.style.display = 'block';
            if (absencesChart) {
                absencesChart.destroy();
                absencesChart = null;
            }
            return;
        }

        if (absencesChartWrap) absencesChartWrap.style.display = 'block';
        if (absencesEmpty) absencesEmpty.style.display = 'none';
        try { await deps.ensureChartJs(); } catch { return; }

        const dataGroup = period === 'week' ? analytics.byWeek : analytics.byMonth;
        const isDark = document.documentElement.getAttribute('data-theme') !== 'light';
        const gridColor = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.08)';
        const textColor = isDark ? '#94a3b8' : '#64748b';

        if (absencesChart) {
            absencesChart.destroy();
            absencesChart = null;
        }

        const maxVal = Math.max(...dataGroup.counts, 2);
        absencesChart = new Chart(absencesCanvas, {
            type: 'bar',
            data: {
                labels: dataGroup.labels,
                datasets: [{
                    label: 'Пропуски (Н)',
                    data: dataGroup.counts,
                    backgroundColor: 'rgba(239, 68, 68, 0.72)',
                    borderColor: '#ef4444',
                    borderWidth: 1.5,
                    borderRadius: 7,
                    hoverBackgroundColor: '#ef4444',
                    maxBarThickness: 38
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: { duration: 350, easing: 'easeOutQuart' },
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        callbacks: {
                            title: items => items[0]?.label || '',
                            label: item => ` ${item.raw} ${deps.pluralizeAbsences(item.raw)}`
                        },
                        padding: 10,
                        cornerRadius: 10
                    }
                },
                scales: {
                    x: {
                        grid: { color: gridColor },
                        ticks: { color: textColor, font: { size: 11, weight: '600' } }
                    },
                    y: {
                        beginAtZero: true,
                        suggestedMax: maxVal + 1,
                        grid: { color: gridColor },
                        ticks: { color: textColor, font: { size: 11, weight: '600' }, stepSize: 1, precision: 0 }
                    }
                }
            }
        });
    }

    function updateUserEntryFromJournal(userId, data, lastSync) {
        const u = users.find(item => String(item.userId) === String(userId));
        if (!u || !data) return;
        if (data.studentName) u.studentName = data.studentName;
        if (data.group) u.group = data.group;
        u.average = data.weightedAverage || data.average || u.average || null;
        if (typeof data.totalAbsences === 'number') u.totalAbsences = data.totalAbsences;
        if (Array.isArray(data.subjects)) u.subjectsCount = data.subjects.length;
        if (lastSync) u.lastSync = lastSync;
        renderSelect();
        renderUserList();
    }

    function renderJournal(userId, payload) {
        const data = payload?.data;
        if (!data) return;
        const selectedUser = users.find(u => String(u.userId) === String(userId));
        const lastSync = Number(payload.lastSync || 0);
        const exactTime = formatExactKyivTime(lastSync);

        const displayName = (data.studentName || selectedUser?.studentName || selectedUser?.name || `ID ${userId}`).trim();
        if (studentNameEl) studentNameEl.textContent = displayName;

        if (studentAvatarEl) {
            studentAvatarEl.replaceChildren();
            const initials = deps.getStudentInitials(displayName);
            const fallback = () => {
                studentAvatarEl.replaceChildren();
                studentAvatarEl.textContent = initials;
                studentAvatarEl.style.fontSize = initials === '🎓' ? '22px' : '16px';
                studentAvatarEl.style.fontWeight = '800';
            };
            if (selectedUser?.photo_url && /^https?:\/\//i.test(selectedUser.photo_url)) {
                const img = document.createElement('img');
                img.src = selectedUser.photo_url;
                img.alt = '';
                img.referrerPolicy = 'no-referrer';
                img.style.width = '100%';
                img.style.height = '100%';
                img.style.objectFit = 'cover';
                img.style.borderRadius = 'inherit';
                img.onerror = fallback;
                studentAvatarEl.appendChild(img);
            } else {
                fallback();
            }
        }

        if (studentTgMetaEl) {
            const parts = [];
            if (selectedUser?.username) parts.push(`@${selectedUser.username}`);
            parts.push(`ID: ${userId}`);
            studentTgMetaEl.textContent = parts.join(' · ');
        }

        const studentGroup = data.group || selectedUser?.group || '';
        if (studentGroupEl) studentGroupEl.textContent = studentGroup || 'ЛНУ';

        if (statGpaEl) {
            statGpaEl.textContent = data.weightedAverage || data.average || '0.0';
            const gpaLbl = statGpaEl.nextElementSibling;
            if (gpaLbl) gpaLbl.textContent = data.weightedAverage ? 'Рейтинг ЄКТС' : 'Середній бал';
        }
        if (statCountEl) statCountEl.textContent = String((data.subjects && data.subjects.length) || 0);
        if (statSyncEl) {
            statSyncEl.textContent = lastSync ? deps.formatRelativeSyncTime(lastSync) : '—';
            statSyncEl.title = exactTime ? `Оновлено: ${exactTime} (Київ)` : '';
        }
        if (syncExactPill) {
            if (exactTime) {
                syncExactPill.textContent = `🕒 Оновлено: ${exactTime}`;
                syncExactPill.style.display = 'inline-flex';
            } else {
                syncExactPill.style.display = 'none';
            }
        }

        if (offlineBanner) {
            if (payload.staleAuth) {
                offlineBanner.textContent = '⚠️ Пароль у Деканаті змінився. Показано збережену копію журналу.';
                offlineBanner.style.display = 'block';
            } else if (payload.offline) {
                offlineBanner.textContent = '🛡️ Відображається збережена копія журналу (Деканат тимчасово не відповідає).';
                offlineBanner.style.display = 'block';
            } else {
                offlineBanner.style.display = 'none';
            }
        }

        const analytics = deps.computeAbsencesAnalytics(data.subjects || []);
        absencesAnalytics = analytics;
        const totalAbsences = (typeof data.totalAbsences === 'number') ? data.totalAbsences : analytics.totalAbsences;
        if (statAbsencesEl) {
            statAbsencesEl.textContent = String(totalAbsences);
            statAbsencesEl.classList.toggle('has-absences', totalAbsences > 0);
        }
        renderAbsencesChart(analytics, absencesPeriod);

        // Pass ONLY the target student's own group — never the admin's active group.
        const dossier = deps.enrichStudentDossier(data.dossier, studentGroup, displayName);
        if (dossierCard) {
            dossierCard.style.display = 'block';
            if (dossierUni) dossierUni.textContent = dossier.university || 'Львівський національний університет імені Івана Франка';
            if (dossierFaculty) dossierFaculty.textContent = dossier.faculty || '—';
            if (dossierSpecialty) dossierSpecialty.textContent = dossier.specialty || '—';
            if (dossierDegree) dossierDegree.textContent = dossier.degree || '—';
            if (dossierStudyForm) dossierStudyForm.textContent = dossier.studyForm || '—';
            if (dossierPayment) dossierPayment.textContent = dossier.paymentForm || '—';
            if (dossierTerm) dossierTerm.textContent = dossier.studyTerm || '—';
            if (dossierOrder) dossierOrder.textContent = dossier.enrollmentOrder || '—';
            if (dossierGradDate) dossierGradDate.textContent = dossier.graduationDate || '—';

            const prog = deps.calculateAcademicProgress(dossier, dossier.group || studentGroup);
            if (dossierCourse) dossierCourse.textContent = prog.courseText;
            if (dossierTimelineBar) dossierTimelineBar.style.width = `${prog.progressPercent}%`;
            if (dossierStartYear) dossierStartYear.textContent = prog.startYearText;
            if (dossierEndYear) dossierEndYear.textContent = prog.endYearText;
            if (dossierProgressText) dossierProgressText.textContent = prog.progressText;
        }

        if (paymentPill) {
            const payText = dossier.paymentForm || '';
            if (payText && payText !== '—') {
                paymentPill.textContent = payText;
                paymentPill.style.display = 'inline-flex';
                if (/контракт|кошти/i.test(payText)) {
                    paymentPill.style.background = 'rgba(59,130,246,0.12)';
                    paymentPill.style.color = '#3b82f6';
                    paymentPill.style.borderColor = 'rgba(59,130,246,0.25)';
                } else {
                    paymentPill.style.background = 'rgba(16,185,129,0.12)';
                    paymentPill.style.color = '#10b981';
                    paymentPill.style.borderColor = 'rgba(16,185,129,0.25)';
                }
            } else {
                paymentPill.style.display = 'none';
            }
        }

        const subjectsHash = `${userId}:${JSON.stringify(data.subjects || [])}`;
        if (subjectsListEl && (subjectsHash !== lastRenderedSubjectsHash || subjectsListEl.children.length === 0)) {
            lastRenderedSubjectsHash = subjectsHash;
            allExpanded = false;
            syncExpandAllButton();

            if (searchWrap) {
                searchWrap.style.display = (data.subjects && data.subjects.length > 1) ? 'flex' : 'none';
            }
            if (searchInput) searchInput.value = '';
            if (searchClear) searchClear.style.display = 'none';

            if (data.subjects && data.subjects.length > 0) {
                subjectsListEl.innerHTML = data.subjects.map((s, idx) => deps.renderSubjectCard(s, idx)).join('');
                subjectsListEl.querySelectorAll('.subject-grade-header').forEach(hdr => {
                    hdr.addEventListener('click', () => {
                        deps.haptic('selection');
                        const card = hdr.closest('.subject-grade-card');
                        if (card) card.classList.toggle('expanded');
                    });
                });
            } else {
                subjectsListEl.innerHTML = '<div style="text-align:center;padding:30px 15px;color:var(--text-muted);font-size:13px;">У журналі Деканату поки що немає предметів за обраний період.</div>';
            }
        }

        showView('dashboard');
    }

    async function fetchJournal(userId, forceRefresh = false) {
        if (!deps.isUserAdmin()) {
            clearAllStudentData('Потрібен вхід адміністратора');
            return;
        }
        if (!userId) {
            showView('empty');
            return;
        }

        clearError();
        const fetchId = ++activeFetchId;

        if (!forceRefresh && journalCache.has(userId)) {
            renderJournal(userId, journalCache.get(userId));
            return;
        }

        if (refreshBtn) refreshBtn.classList.add('spinning');
        if (!forceRefresh || String(selectedUserId) !== String(userId) || dashboardView?.style.display !== 'block') {
            showView('loading');
        }

        try {
            const qs = `userId=${encodeURIComponent(userId)}${forceRefresh ? '&refresh=1' : ''}`;
            const res = await deps.requestAdminJournal(qs);
            if (fetchId !== activeFetchId) return;

            if (res.status === 403 || res.status === 401) {
                clearAllStudentData('Потрібен вхід адміністратора');
                return;
            }
            const json = await res.json().catch(() => null);
            if (!res.ok || !json?.ok || !json?.data) {
                const msg = json?.error === 'USER_NOT_CONNECTED'
                    ? 'Цей користувач відключив Деканат.'
                    : json?.error === 'AUTH_INVALID_CREDENTIALS'
                        ? 'Пароль користувача в Деканаті недійсний.'
                        : (json?.error || 'Не вдалося завантажити журнал користувача.');
                throw new Error(msg);
            }

            journalCache.set(userId, json);
            updateUserEntryFromJournal(userId, json.data, json.lastSync);
            renderJournal(userId, json);

            if (forceRefresh) {
                if (json.staleAuth) {
                    deps.showGlobalToast('Пароль у Деканаті змінився — показано збережену копію.', '⚠️', 3500, 'warning');
                } else if (json.offline || json.data.partialFetch) {
                    deps.showGlobalToast('Не всі дані оновлено. Показано останні доступні оцінки.', '⚠️', 3500, 'warning');
                } else {
                    deps.haptic('success');
                }
            }
        } catch (err) {
            if (fetchId !== activeFetchId) return;
            showError(err?.message || 'Помилка завантаження журналу.');
            if (!journalCache.has(userId)) {
                showView('empty');
            }
        } finally {
            if (fetchId === activeFetchId && refreshBtn) {
                refreshBtn.classList.remove('spinning');
            }
        }
    }

    function selectUser(userId, opts = {}) {
        selectedUserId = String(userId || '');
        if (opts.collapseList && selectedUserId) listVisible = false;
        renderSelect();
        renderUserList();
        if (selectedUserId) {
            fetchJournal(selectedUserId, false);
        } else {
            clearError();
            showView('empty');
        }
    }

    // Wire events
    if (toggleListBtn) {
        toggleListBtn.addEventListener('click', () => {
            deps.haptic('selection');
            listVisible = !listVisible;
            updateListVisibility();
        });
    }
    if (reloadUsersBtn) {
        reloadUsersBtn.addEventListener('click', () => {
            deps.haptic('selection');
            loadUsers(true);
        });
    }
    if (userSearchInput) {
        userSearchInput.addEventListener('input', e => {
            listVisible = true;
            applyUserFilter(e.target.value);
        });
    }
    if (userSearchClear && userSearchInput) {
        userSearchClear.addEventListener('click', () => {
            userSearchInput.value = '';
            listVisible = true;
            applyUserFilter('');
            userSearchInput.focus();
        });
    }
    if (userSelect) {
        userSelect.addEventListener('change', e => {
            deps.haptic('selection');
            selectUser(e.target.value, { collapseList: Boolean(e.target.value) });
        });
    }
    if (prevUserBtn) {
        prevUserBtn.addEventListener('click', () => {
            const idx = filteredUsers.findIndex(u => String(u.userId) === String(selectedUserId));
            if (idx > 0) {
                deps.haptic('selection');
                selectUser(filteredUsers[idx - 1].userId, { collapseList: true });
            }
        });
    }
    if (nextUserBtn) {
        nextUserBtn.addEventListener('click', () => {
            const idx = filteredUsers.findIndex(u => String(u.userId) === String(selectedUserId));
            if (idx !== -1 && idx < filteredUsers.length - 1) {
                deps.haptic('selection');
                selectUser(filteredUsers[idx + 1].userId, { collapseList: true });
            }
        });
    }
    if (refreshBtn) {
        refreshBtn.addEventListener('click', () => {
            if (!selectedUserId) return;
            deps.haptic('selection');
            fetchJournal(selectedUserId, true);
        });
    }
    if (searchInput) {
        searchInput.addEventListener('input', e => filterSubjects(e.target.value));
    }
    if (searchClear && searchInput) {
        searchClear.addEventListener('click', () => {
            searchInput.value = '';
            filterSubjects('');
            searchInput.focus();
        });
    }
    if (legendBtn) {
        legendBtn.addEventListener('click', () => {
            deps.haptic('selection');
            deps.openLegend();
        });
    }
    if (expandAllBtn && subjectsListEl) {
        expandAllBtn.addEventListener('click', () => {
            deps.haptic('selection');
            allExpanded = !allExpanded;
            subjectsListEl.querySelectorAll('.subject-grade-card').forEach(card => {
                card.classList.toggle('expanded', allExpanded);
            });
            syncExpandAllButton();
        });
    }
    if (dossierToggle && dossierCard) {
        dossierToggle.addEventListener('click', () => {
            deps.haptic('selection');
            dossierCard.classList.toggle('collapsed');
        });
    }
    if (btnAbsMonth) {
        btnAbsMonth.addEventListener('click', () => {
            if (absencesPeriod === 'month') return;
            absencesPeriod = 'month';
            btnAbsMonth.classList.add('active');
            if (btnAbsWeek) btnAbsWeek.classList.remove('active');
            deps.haptic('selection');
            if (absencesAnalytics) renderAbsencesChart(absencesAnalytics, 'month');
        });
    }
    if (btnAbsWeek) {
        btnAbsWeek.addEventListener('click', () => {
            if (absencesPeriod === 'week') return;
            absencesPeriod = 'week';
            btnAbsWeek.classList.add('active');
            if (btnAbsMonth) btnAbsMonth.classList.remove('active');
            deps.haptic('selection');
            if (absencesAnalytics) renderAbsencesChart(absencesAnalytics, 'week');
        });
    }

    try {
        new MutationObserver(mutations => {
            for (const m of mutations) {
                if (m.attributeName === 'data-theme' && absencesAnalytics) {
                    renderAbsencesChart(absencesAnalytics, absencesPeriod);
                }
            }
        }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    } catch {}

    return {
        open() {
            if (!deps.isUserAdmin()) {
                clearAllStudentData('Потрібен вхід адміністратора');
                return;
            }
            if (!hasLoadedUsers || users.length === 0) {
                loadUsers(false);
            } else {
                renderSelect();
                renderUserList();
                if (!selectedUserId) showView('empty');
            }
        }
    };
}
