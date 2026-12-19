function renderCustomLessonItems(containerId, list, scope) {
    const container = document.getElementById(containerId);
    if (!container) return;
    if (!list || list.length === 0) {
        container.innerHTML = scope === 'admin'
            ? '<div style="font-size:13px;color:var(--text-muted);text-align:center;padding:14px;background:var(--bg-card);border:1px dashed var(--border);border-radius:12px;">Немає групових кастомних пар</div>'
            : '<div style="font-size:13px;color:var(--text-muted);text-align:center;padding:14px;background:var(--bg-body);border:1px dashed var(--border);border-radius:12px;">Ви ще не додали жодної власної пари</div>';
        return;
    }

    container.innerHTML = list.map(cl => {
        let typeBadgeStyle = '';
        if (cl.type === 'ДВВС') typeBadgeStyle = 'background:rgba(234,179,8,0.18);color:#eab308;border:1px solid rgba(234,179,8,0.35);';
        else if (cl.type === 'Лекція') typeBadgeStyle = 'background:rgba(59,130,246,0.18);color:#60a5fa;border:1px solid rgba(59,130,246,0.35);';
        else if (cl.type === 'Практична') typeBadgeStyle = 'background:rgba(16,185,129,0.18);color:#34d399;border:1px solid rgba(16,185,129,0.35);';
        else if (cl.type === 'Лабораторна') typeBadgeStyle = 'background:rgba(244,63,94,0.18);color:#fb7185;border:1px solid rgba(244,63,94,0.35);';
        else typeBadgeStyle = 'background:var(--bg-card);color:var(--text-main);border:1px solid var(--border);';

        const periodicityLabels = { 'both': 'Щотижня', 'numerator': 'Чисельник', 'denominator': 'Знаменник' };
        const periodicityLabel = periodicityLabels[cl.periodicity] || 'Щотижня';
        const dayLabel = uaDays[cl.dayOfWeek] || 'День';
        const timeSlotLabel = (cl.slot && cl.slot !== 'custom') ? `${cl.start}–${cl.end} (${cl.slot} пара)` : `${cl.start}–${cl.end}`;

        return `
            <div class="custom-lesson-item">
                <div class="custom-lesson-info">
                    <div style="display:flex;align-items:center;gap:6px;margin-bottom:3px;flex-wrap:wrap;">
                        <span class="custom-lesson-badge" style="${typeBadgeStyle}">${escapeHtml(cl.type || 'Пара')}</span>
                        <span class="custom-lesson-badge" style="background:rgba(100,116,139,0.15);color:var(--text-muted);border:1px solid var(--border);">${periodicityLabel}</span>
                        ${cl.group && cl.group !== 'all' ? `<span class="custom-lesson-badge" style="background:var(--bg-purple);color:var(--accent-purple);border:1px solid rgba(168,85,247,0.3);">Підгр. ${cl.group}</span>` : ''}
                    </div>
                    <div class="custom-lesson-title" title="${escapeHtml(cl.title)}">${escapeHtml(cl.title)}</div>
                    <div class="custom-lesson-meta">
                        <span>📅 ${dayLabel}</span>
                        <span>⏱ ${timeSlotLabel}</span>
                        ${cl.room ? `<span>📍 ${escapeHtml(cl.room)}</span>` : ''}
                        ${cl.teacher ? `<span>👤 ${escapeHtml(shortTeacher(cl.teacher))}</span>` : ''}
                    </div>
                </div>
                <div class="custom-lesson-actions">
                    <button type="button" class="custom-lesson-btn cl-edit-btn" data-id="${cl.id}" data-scope="${scope}" title="Редагувати">✏️</button>
                    <button type="button" class="custom-lesson-btn danger cl-del-btn" data-id="${cl.id}" data-scope="${scope}" title="Видалити">🗑</button>
                </div>
            </div>
        `;
    }).join('');

    container.querySelectorAll('.cl-edit-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = btn.dataset.id;
            const sc = btn.dataset.scope;
            const item = (sc === 'admin' ? gAdminCustomLessons : getLocalCustomLessons(state.scheduleGroup)).find(l => l.id === id);
            if (item) openCustomLessonModal({ scope: sc, lesson: item });
        });
    });

    container.querySelectorAll('.cl-del-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = btn.dataset.id;
            const sc = btn.dataset.scope;
            if (sc === 'admin') deleteAdminCustomLesson(id);
            else deleteLocalCustomLesson(id);
        });
    });
}

function renderLocalCustomLessons() {
    const list = getLocalCustomLessons(state.scheduleGroup);
    renderCustomLessonItems('local-custom-lessons-list', list, 'local');
}

function renderAdminCustomLessons() {
    renderCustomLessonItems('admin-custom-lessons-list', gAdminCustomLessons, 'admin');
}

function deleteLocalCustomLesson(id) {
    if (!confirm('Видалити цю пару зі свого розкладу?')) return;
    let list = getLocalCustomLessons(state.scheduleGroup);
    list = list.filter(l => l.id !== id);
    saveLocalCustomLessons(state.scheduleGroup, list);
    renderLocalCustomLessons();
    render();
}

async function deleteAdminCustomLesson(id) {
    if (!confirm('Видалити цю пару для всієї групи? Вона зникне у всіх студентів.')) return;
    const nextList = (gAdminCustomLessons || []).filter(l => l.id !== id);
    try {
        const result = await saveAdminField({ customLessons: nextList });
        if (result) {
            gAdminCustomLessons = nextList;
            renderAdminCustomLessons();
            render();
            if (typeof showGlobalToast === 'function') showGlobalToast('Пару видалено для всієї групи', '🗑️', 2500, 'info');
        } else {
            if (typeof showGlobalToast === 'function') showGlobalToast('Помилка видалення', '⚠️', 3000, 'error');
            else alert('Помилка видалення');
        }
    } catch (e) {
        console.error('deleteAdminCustomLesson error:', e);
        if (typeof showGlobalToast === 'function') showGlobalToast('Помилка видалення: ' + (e.message || e), '⚠️', 3000, 'error');
        else alert('Помилка видалення: ' + (e.message || e));
    }
}

function openCustomLessonModal({ scope = 'local', lesson = null }) {
    const modal = document.getElementById('custom-lesson-modal');
    if (!modal) return;
    const titleEl = document.getElementById('custom-lesson-modal-title');
    const editIdEl = document.getElementById('cl-edit-id');
    const scopeEl = document.getElementById('cl-scope');
    const titleInput = document.getElementById('cl-title');
    const typeSelect = document.getElementById('cl-type');
    const daySelect = document.getElementById('cl-day');
    const periodicitySelect = document.getElementById('cl-periodicity');
    const slotSelect = document.getElementById('cl-slot');
    const startTimeInput = document.getElementById('cl-start-time');
    const endTimeInput = document.getElementById('cl-end-time');
    const roomInput = document.getElementById('cl-room');
    const teacherInput = document.getElementById('cl-teacher');
    const subgroupSelect = document.getElementById('cl-subgroup');
    const customTimeRow = document.getElementById('cl-custom-time-row');

    scopeEl.value = scope;
    if (lesson) {
        titleEl.textContent = scope === 'admin' ? 'Редагувати групову пару' : 'Редагувати власну пару';
        editIdEl.value = lesson.id;
        titleInput.value = lesson.title || '';
        typeSelect.value = lesson.type || 'ДВВС';
        daySelect.value = String(lesson.dayOfWeek ?? 1);
        periodicitySelect.value = lesson.periodicity || 'both';
        const isCustom = lesson.slot === 'custom' || (!STANDARD_PAIR_SLOTS[lesson.slot] && lesson.start);
        slotSelect.value = isCustom ? 'custom' : (lesson.slot || '1');
        startTimeInput.value = lesson.start || '08:30';
        endTimeInput.value = lesson.end || '09:50';
        roomInput.value = lesson.room || '';
        teacherInput.value = lesson.teacher || '';
        subgroupSelect.value = lesson.group || 'all';
        if (customTimeRow) customTimeRow.style.display = isCustom ? 'grid' : 'none';
    } else {
        titleEl.textContent = scope === 'admin' ? 'Додати пару для всієї групи' : 'Додати власну пару';
        editIdEl.value = '';
        titleInput.value = '';
        typeSelect.value = 'ДВВС';
        daySelect.value = '1';
        periodicitySelect.value = 'both';
        slotSelect.value = '1';
        startTimeInput.value = '08:30';
        endTimeInput.value = '09:50';
        roomInput.value = '';
        teacherInput.value = '';
        subgroupSelect.value = 'all';
        if (customTimeRow) customTimeRow.style.display = 'none';
    }

    modal.classList.add('active');
    setTimeout(() => titleInput.focus(), 150);
}

function closeCustomLessonModal() {
    const modal = document.getElementById('custom-lesson-modal');
    if (modal) modal.classList.remove('active');
}

function initCustomLessonsUI() {
    const modal = document.getElementById('custom-lesson-modal');
    const closeBtn = document.getElementById('close-custom-lesson-modal');
    const cancelBtn = document.getElementById('cl-cancel-btn');
    const saveBtn = document.getElementById('cl-save-btn');
    const slotSelect = document.getElementById('cl-slot');
    const customTimeRow = document.getElementById('cl-custom-time-row');
    const startTimeInput = document.getElementById('cl-start-time');
    const endTimeInput = document.getElementById('cl-end-time');

    const addLocalBtn = document.getElementById('btn-add-local-custom-lesson');
    if (addLocalBtn && !addLocalBtn._inited) {
        addLocalBtn._inited = true;
        addLocalBtn.addEventListener('click', () => {
            haptic('light');
            openCustomLessonModal({ scope: 'local' });
        });
    }

    const addAdminBtn = document.getElementById('btn-add-admin-custom-lesson');
    if (addAdminBtn && !addAdminBtn._inited) {
        addAdminBtn._inited = true;
        addAdminBtn.addEventListener('click', () => {
            haptic('light');
            openCustomLessonModal({ scope: 'admin' });
        });
    }

    if (closeBtn && !closeBtn._inited) {
        closeBtn._inited = true;
        closeBtn.addEventListener('click', closeCustomLessonModal);
    }
    if (cancelBtn && !cancelBtn._inited) {
        cancelBtn._inited = true;
        cancelBtn.addEventListener('click', closeCustomLessonModal);
    }
    if (modal && !modal._inited) {
        modal._inited = true;
        modal.addEventListener('click', e => { if (e.target === modal) closeCustomLessonModal(); });
    }

    if (slotSelect && !slotSelect._inited) {
        slotSelect._inited = true;
        slotSelect.addEventListener('change', () => {
            if (slotSelect.value === 'custom') {
                if (customTimeRow) customTimeRow.style.display = 'grid';
                if (startTimeInput && !startTimeInput.value) startTimeInput.value = '08:30';
                if (endTimeInput && !endTimeInput.value) endTimeInput.value = '09:50';
            } else {
                if (customTimeRow) customTimeRow.style.display = 'none';
                const slotData = STANDARD_PAIR_SLOTS[slotSelect.value];
                if (slotData) {
                    if (startTimeInput) startTimeInput.value = slotData.start;
                    if (endTimeInput) endTimeInput.value = slotData.end;
                }
            }
        });
    }

    if (saveBtn && !saveBtn._inited) {
        saveBtn._inited = true;
        saveBtn.addEventListener('click', async () => {
            const titleInput = document.getElementById('cl-title');
            const title = (titleInput ? titleInput.value : '').trim();
            if (!title) {
                alert('Введіть назву пари');
                if (titleInput) titleInput.focus();
                return;
            }

            const scope = document.getElementById('cl-scope').value;
            const editId = document.getElementById('cl-edit-id').value;
            const type = document.getElementById('cl-type').value;
            const dayOfWeek = parseInt(document.getElementById('cl-day').value, 10);
            const periodicity = document.getElementById('cl-periodicity').value;
            const slot = document.getElementById('cl-slot').value;
            let start = startTimeInput ? startTimeInput.value.trim() : '08:30';
            let end = endTimeInput ? endTimeInput.value.trim() : '09:50';
            if (slot !== 'custom' && STANDARD_PAIR_SLOTS[slot]) {
                start = STANDARD_PAIR_SLOTS[slot].start;
                end = STANDARD_PAIR_SLOTS[slot].end;
            } else {
                if (!start || !end) {
                    alert('Вкажіть час початку та завершення пари');
                    return;
                }
            }
            const room = document.getElementById('cl-room').value.trim();
            const teacher = document.getElementById('cl-teacher').value.trim();
            const group = document.getElementById('cl-subgroup').value;

            const lessonObj = {
                id: editId || ('cl_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5)),
                title,
                type,
                dayOfWeek,
                periodicity,
                slot,
                start,
                end,
                room,
                teacher,
                group
            };

            if (scope === 'local') {
                let list = getLocalCustomLessons(state.scheduleGroup);
                if (editId) {
                    const idx = list.findIndex(l => l.id === editId);
                    if (idx >= 0) list[idx] = lessonObj;
                    else list.push(lessonObj);
                } else {
                    list.push(lessonObj);
                }
                saveLocalCustomLessons(state.scheduleGroup, list);
                renderLocalCustomLessons();
                render();
                closeCustomLessonModal();
                haptic('success');
            } else if (scope === 'admin') {
                saveBtn.disabled = true;
                saveBtn.textContent = '…';
                try {
                    let nextAdminList = [...(gAdminCustomLessons || [])];
                    if (editId) {
                        const idx = nextAdminList.findIndex(l => l.id === editId);
                        if (idx >= 0) nextAdminList[idx] = lessonObj;
                        else nextAdminList.push(lessonObj);
                    } else {
                        nextAdminList.push(lessonObj);
                    }
                    const res = await saveAdminField({ customLessons: nextAdminList });
                    if (res) {
                        gAdminCustomLessons = nextAdminList;
                        renderAdminCustomLessons();
                        render();
                        closeCustomLessonModal();
                        haptic('success');
                        if (typeof showGlobalToast === 'function') showGlobalToast('Пару збережено для всієї групи!', '👥', 2500, 'success');
                    } else {
                        if (typeof showGlobalToast === 'function') showGlobalToast('Помилка збереження пари', '⚠️', 3000, 'error');
                        else alert('Помилка збереження');
                    }
                } catch (err) {
                    console.error('Error saving admin custom lesson:', err);
                    if (typeof showGlobalToast === 'function') showGlobalToast('Помилка: ' + (err.message || err), '⚠️', 3000, 'error');
                    else alert('Помилка збереження: ' + (err.message || err));
                } finally {
                    saveBtn.disabled = false;
                    saveBtn.textContent = 'Зберегти';
                }
            }
        });
    }
}
