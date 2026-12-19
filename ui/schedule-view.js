function getLocalMonday(d) { const di=new Date(d); const day=di.getDay()===0?7:di.getDay(); di.setDate(di.getDate()-day+1); di.setHours(0,0,0,0); return di; }

function getWeekParityInfo(targetDate) {
    const monday = getLocalMonday(targetDate);
    const refMonday = new Date(2026, 7, 31, 0, 0, 0, 0);
    const diffWeeks = Math.round((monday.getTime() - refMonday.getTime()) / (7 * 86400000));
    const isNumerator = (((diffWeeks % 2) + 2) % 2) === 0;
    const sunday = new Date(monday);
    sunday.setDate(sunday.getDate() + 6);
    return {
        isNumerator,
        name: isNumerator ? 'Чисельник' : 'Знаменник',
        rangeText: `${monday.getDate()} ${monthNames[monday.getMonth()]} – ${sunday.getDate()} ${monthNames[sunday.getMonth()]}`,
        monday,
        sunday
    };
}

function updateWeekTabBadges() {
    const nowKyiv = getKyivDate();
    const thisMonday = getLocalMonday(nowKyiv);
    const thisSunday = new Date(thisMonday); thisSunday.setDate(thisSunday.getDate() + 6);
    const nextMonday = new Date(thisMonday); nextMonday.setDate(nextMonday.getDate() + 7);
    const nextSunday = new Date(nextMonday); nextSunday.setDate(nextSunday.getDate() + 6);

    const lastExamIso = getGroupLastExamIso();
    const labelForWeek = (mon, sun) => {
        const mIso = localDateToIso(mon), sIso = localDateToIso(sun);
        if (mIso <= WINTER_BREAK_END_ISO && sIso >= EXAM_SESSION_START_ISO) {
            return mIso > lastExamIso ? 'Канікули' : 'Сесія';
        }
        return getWeekParityInfo(mon).name;
    };

    const bThis = document.getElementById('tab-badge-this-week');
    const bNext = document.getElementById('tab-badge-next-week');
    if (bThis) bThis.textContent = ` · ${labelForWeek(thisMonday, thisSunday)}`;
    if (bNext) bNext.textContent = ` · ${labelForWeek(nextMonday, nextSunday)}`;
}
const STANDARD_PAIR_SLOTS = {
    '1': { start: '08:30', end: '09:50', label: '1 пара (08:30 – 09:50)' },
    '2': { start: '10:10', end: '11:30', label: '2 пара (10:10 – 11:30)' },
    '3': { start: '11:50', end: '13:10', label: '3 пара (11:50 – 13:10)' },
    '4': { start: '13:30', end: '14:50', label: '4 пара (13:30 – 14:50)' },
    '5': { start: '15:05', end: '16:25', label: '5 пара (15:05 – 16:25)' },
    '6': { start: '16:40', end: '18:00', label: '6 пара (16:40 – 18:00)' },
    '7': { start: '18:10', end: '19:30', label: '7 пара (18:10 – 19:30)' }
};

function escapeHtml(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

function getLocalCustomLessons(groupId = state.scheduleGroup) {
    try {
        const raw = storage.get('local_custom_lessons_' + groupId, '[]');
        const list = JSON.parse(raw);
        return Array.isArray(list) ? list : [];
    } catch(e) {
        return [];
    }
}

function saveLocalCustomLessons(groupId, list) {
    try {
        storage.set('local_custom_lessons_' + groupId, JSON.stringify(list || []));
        if (window.CloudSync) window.CloudSync.push();
    } catch(e) {}
}

function isCustomLessonActiveForDate(cl, targetDate) {
    const dateIso = localDateToIso(targetDate);
    // Suppress recurring custom lessons during Winter Exam Session & Winter Holidays (2026-12-19 .. 2027-02-07);
    // automatically resumes on 2027-02-08 (start of 2nd semester)
    if (isInExamOrWinterBreak(dateIso)) return false;
    const dayIndex = targetDate.getDay();
    if (Number(cl.dayOfWeek) !== dayIndex) return false;
    if (state.group !== 'all' && cl.group && cl.group !== 'all' && String(cl.group) !== String(state.group)) {
        return false;
    }
    const parity = getWeekParityInfo(targetDate);
    if (cl.periodicity === 'numerator' && !parity.isNumerator) return false;
    if (cl.periodicity === 'denominator' && parity.isNumerator) return false;
    return true;
}

function dayHasLessons(d) {
    const iso = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    if (gSchedule && gSchedule.byDate[iso] && gSchedule.byDate[iso].length) return true;
    const local = getLocalCustomLessons(state.scheduleGroup);
    const admin = gAdminCustomLessons || [];
    return [...admin, ...local].some(cl => isCustomLessonActiveForDate(cl, d));
}

function findMod(dateStr, lessonTitle) {
    return gScheduleMods.find(m => m.date === dateStr && lessonTitle.toLowerCase().includes(m.lesson.toLowerCase()));
}
function findLessonAnn(lessonTitle) {
    return gLessonAnns.filter(a => lessonTitle.toLowerCase().includes(a.subject.toLowerCase()));
}

function daysBetweenIso(fromIso, toIso) {
    const [y1, m1, d1] = fromIso.split('-').map(Number);
    const [y2, m2, d2] = toIso.split('-').map(Number);
    return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

function formatHumanIsoDate(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return `${uaDays[dt.getDay()]}, ${d} ${monthNames[m - 1]}`;
}

function switchToExamsTab() {
    state.tab = 'exams';
    if (typeof haptic === 'function') haptic('selection');
    render();
}
window.switchToExamsTab = switchToExamsTab;

function renderExamsTimeline() {
    const exams = getOfficialWinterExams(state.groupName);
    const kyivNow = getKyivDate();
    const todayIso = localDateToIso(kyivNow);
    const nowSecs = kyivNow.getHours() * 3600 + kyivNow.getMinutes() * 60 + kyivNow.getSeconds();

    if (!exams.length) {
        return `<div class="exam-prep-card"><div class="exam-prep-icon">🎓</div><div class="exam-prep-title">Розклад зимової сесії</div><div class="exam-prep-sub">Для групи ${escapeHtml(state.groupName)} список іспитів бакалаврату не знайдено. 2-й семестр розпочнеться 8 лютого.</div></div>`;
    }

    const lastExamIso = exams[exams.length - 1].isoDate;
    const passedCount = exams.filter(ex => ex.isoDate < todayIso || (ex.isoDate === todayIso && nowSecs > timeToSeconds(ex.end))).length;

    let html = `<div class="week-parity-card">` +
        `<div class="week-parity-badge num">` +
        `<span class="week-parity-dot"></span>` +
        `<span class="week-parity-name">🎓 Зимова сесія · ${exams.length} ${pluralExams(exams.length)}</span>` +
        `</div>` +
        `<div class="week-parity-range">Складено: ${passedCount}/${exams.length}</div>` +
        `</div>`;

    exams.forEach((ex, idx) => {
        const diffDays = daysBetweenIso(todayIso, ex.isoDate);
        let statusHtml = '';
        if (diffDays < 0 || (diffDays === 0 && nowSecs > timeToSeconds(ex.end))) {
            statusHtml = `<span class="exam-status-pill done">✓ Складено</span>`;
        } else if (diffDays === 0) {
            statusHtml = `<span class="exam-status-pill today">🔥 Сьогодні</span>`;
        } else if (diffDays === 1) {
            statusHtml = `<span class="exam-status-pill soon">⏳ Завтра</span>`;
        } else {
            statusHtml = `<span class="exam-status-pill soon">Через ${diffDays} дн.</span>`;
        }

        const cleanTeacher = shortTeacher(ex.teacher);
        html += `<div class="day-header"><span class="day-title">${escapeHtml(formatHumanIsoDate(ex.isoDate))}</span>${statusHtml}</div>`;
        html += `<div class="lesson-card exam-card">` +
            `<div class="lesson-card-inner">` +
            `<div class="time-block"><span class="time-start">${escapeHtml(ex.start)}</span><span class="time-end">${escapeHtml(ex.end)}</span></div>` +
            `<div class="info-block">` +
            `<div class="badges"><span class="badge badge-type badge-type-exam">🎓 Іспит ${idx + 1} з ${exams.length}</span></div>` +
            `<h3 class="lesson-title">${escapeHtml(ex.subject)}</h3>` +
            (ex.room ? `<div class="lesson-meta lesson-meta-room">${ICONS.room}<span>${escapeHtml(ex.room)}</span></div>` : '') +
            (cleanTeacher ? `<div class="lesson-meta lesson-meta-teacher clickable-teacher" data-teacher-lookup="${escapeHtml(ex.teacher)}" title="Натисніть, щоб подивитись розклад викладача (${escapeHtml(ex.teacher)})">${ICONS.teacher}<span>${escapeHtml(cleanTeacher)}</span></div>` : '') +
            `</div></div></div>`;
    });

    const [ly, lm, ld] = lastExamIso.split('-').map(Number);
    html += `<div class="week-compact-break-note" style="justify-content:center;margin-top:14px;">❄️ Канікули після останнього іспиту (${ld} ${monthNames[lm - 1]}) тривають до 7 лют. · Старт 2-го семестру — 8 лют.</div>`;
    return html;
}

function renderDayBlock(targetDate, showHeader=true, isWeekView=false) {
    const dayIndex = targetDate.getDay();
    const kyivNow = getKyivDate();
    const isTodayKyiv = targetDate.getDate()===kyivNow.getDate() && targetDate.getMonth()===kyivNow.getMonth() && targetDate.getFullYear()===kyivNow.getFullYear();
    const nowSecs = kyivNow.getHours()*3600+kyivNow.getMinutes()*60+kyivNow.getSeconds();
    const dateStr = `${targetDate.getFullYear()}-${String(targetDate.getMonth()+1).padStart(2,'0')}-${String(targetDate.getDate()).padStart(2,'0')}`;
    const dayLessons = (gSchedule && gSchedule.byDate[dateStr]) || [];


    const localList = getLocalCustomLessons(state.scheduleGroup).map(l => ({ ...l, isLocalCustom: true }));
    const adminList = (gAdminCustomLessons || []).map(l => ({ ...l, isAdminCustom: true }));
    const activeCustom = [...adminList, ...localList].filter(cl => isCustomLessonActiveForDate(cl, targetDate));

    const convertedCustom = activeCustom.map(cl => ({
        id: cl.id,
        title: cl.title,
        room: cl.room || '',
        teacher: cl.teacher ? shortTeacher(cl.teacher) : '',
        teacherFull: cl.teacher || '',
        type: cl.type || 'ПрС',
        typeLabel: cl.type || 'Практична',
        group: (cl.group && cl.group !== 'all') ? cl.group : null,
        start: cl.start || '08:30',
        end: cl.end || '09:50',
        potik: false,
        isCollective: false,
        isEng: false,
        isLocalCustom: !!cl.isLocalCustom,
        isAdminCustom: !!cl.isAdminCustom,
        periodicity: cl.periodicity
    }));

    const combinedLessons = [...dayLessons, ...convertedCustom].sort((a,b) => timeToSeconds(a.start) - timeToSeconds(b.start));

    const filtered = combinedLessons.filter(l => {
        if(state.group!=='all'&&l.group&&l.group.toString()!==state.group) return false;
        if(l.isEng&&state.engTeacher!=='all'&&l.teacherFull!==state.engTeacher) return false;
        return true;
    });

    const inBreak = isInExamOrWinterBreak(dateStr);
    const lastExamIso = getGroupLastExamIso();
    const isVacationDay = inBreak && dateStr > lastExamIso;
    const isExamSessionDay = inBreak && dateStr <= lastExamIso;
    const allExamsOnly = filtered.length > 0 && filtered.every(l => l.type === 'Екз' || l.isExam);

    let html = '';
    if(showHeader) {
        let countBadge = 'Вільно';
        if (filtered.length) {
            countBadge = allExamsOnly
                ? `${filtered.length} ${pluralExams(filtered.length)}`
                : `${filtered.length} ${pluralLessons(filtered.length)}`;
        } else if (isVacationDay) {
            countBadge = 'Канікули';
        } else if (isExamSessionDay) {
            countBadge = 'Підготовка';
        }
        html += `<div class="day-header"><span class="day-title">${uaDays[dayIndex]}, ${targetDate.getDate()} ${monthNames[targetDate.getMonth()]}</span><span class="week-badge">${countBadge}</span></div>`;
    }

    if (filtered.length === 0 && isVacationDay) {
        if (isWeekView) {
            return html + `<div class="week-compact-break-note">❄️ Зимові канікули — відпочивай до 8 лютого</div>`;
        }
        const daysToSem = Math.max(1, daysBetweenIso(dateStr, SECOND_SEMESTER_START_ISO));
        const showNextWeekPreview = dateStr >= '2027-02-01' && dateStr <= WINTER_BREAK_END_ISO;
        return html + `<div class="winter-vacation-card">` +
            `<div class="exam-prep-icon">❄️</div>` +
            `<div class="exam-prep-title">Зимові канікули!</div>` +
            `<div class="exam-prep-sub">Усі іспити зимової сесії успішно позаду. Відпочивай та набирайся сил — розклад 2-го семестру запрацює з <strong>8 лютого</strong>.</div>` +
            `<div class="vacation-countdown-pill">🗓 До 2-го семестру: ${daysToSem} дн.</div>` +
            (showNextWeekPreview ? `<div style="margin-top:14px;"><button class="go-tomorrow-btn" style="margin:0 auto;width:fit-content;" onclick="document.querySelector('[data-tab=&quot;next_week&quot;]').click()">Розклад з 8 лютого →</button></div>` : '') +
            `</div>`;
    }

    if (filtered.length === 0 && isExamSessionDay) {
        if (isWeekView) {
            return html + `<div class="week-compact-break-note">📚 Іспитів немає — підготовка до сесії</div>`;
        }
        const officialExams = getOfficialWinterExams(state.groupName);
        const nextEx = officialExams.find(ex => ex.isoDate > dateStr) || null;
        let nextHtml = '';
        if (nextEx) {
            const diff = daysBetweenIso(dateStr, nextEx.isoDate);
            const diffLabel = diff === 1 ? 'Завтра' : `Через ${diff} дн.`;
            nextHtml = `<div class="next-exam-preview">` +
                `<div class="next-exam-kicker"><span>⏭ Наступний іспит</span><span>${escapeHtml(diffLabel)}</span></div>` +
                `<div class="next-exam-subject">${escapeHtml(nextEx.subject)}</div>` +
                `<div class="next-exam-meta">` +
                `<span>🗓 ${escapeHtml(formatHumanIsoDate(nextEx.isoDate))} · ${escapeHtml(nextEx.start)}</span>` +
                (nextEx.room ? `<span>🏛 ${escapeHtml(nextEx.room)}</span>` : '') +
                (nextEx.teacher ? `<span>👤 ${escapeHtml(shortTeacher(nextEx.teacher))}</span>` : '') +
                `</div></div>`;
        }
        const btnHtml = officialExams.length
            ? `<button class="go-tomorrow-btn" style="margin:16px auto 0;width:fit-content;" onclick="switchToExamsTab()">🎓 Усі іспити сесії (${officialExams.length}) →</button>`
            : '';
        return html + `<div class="exam-prep-card">` +
            `<div class="exam-prep-icon">📚</div>` +
            `<div class="exam-prep-title">У цей день іспитів немає</div>` +
            `<div class="exam-prep-sub">Звичайні пари завершено — триває зимова екзаменаційна сесія. Час на спокійну підготовку!</div>` +
            nextHtml +
            btnHtml +
            `</div>`;
    }

    if((dayIndex===0||dayIndex===6) && filtered.length===0) {
        let out=html+`<div class="empty-state"><span>🎉</span><p>Ура, вихідний!</p>`;
        if(isTodayKyiv) out+=`<button class="go-tomorrow-btn" style="margin:16px auto 0;width:fit-content;" onclick="document.querySelector('[data-tab=&quot;next_week&quot;]').click()">Наст. тиждень →</button>`;
        return out+'</div>';
    }
    if(filtered.length===0) {
        let out=html+`<div class="empty-state"><span>🙌</span><p>На цей день пар немає</p>`;
        if(isTodayKyiv){const isFri=dayIndex===5;const t=isFri?'next_week':'tomorrow';const tx=isFri?'Наст. тиждень':'На завтра';out+=`<button class="go-tomorrow-btn" style="margin:16px auto 0;width:fit-content;" onclick="document.querySelector('[data-tab=&quot;${t}&quot;]').click()">${tx} →</button>`;}
        return out+'</div>';
    }
    let currentLessonId=null, nextLessonId=null;
    if(isTodayKyiv) {
        for(let i=0;i<filtered.length;i++) {
            const l=filtered[i];
            const startS=timeToSeconds(l.start),endS=timeToSeconds(l.end);
            if(nowSecs>=startS&&nowSecs<=endS){currentLessonId=i;break;}
            else if(nowSecs<startS&&nextLessonId===null){nextLessonId=i;}
        }
    }
    html += filtered.map((lesson,idx)=>{
        const title=lesson.title, type=lesson.typeLabel, isPotik=lesson.potik;
        const isExam = lesson.type === 'Екз' || lesson.isExam;
        const cleanTeacher=lesson.teacher;
        let badges='';
        if(type) {
            let typeClass = 'badge-type-default';
            if (isExam) typeClass = 'badge-type-exam';
            else if (type === 'ДВВС') typeClass = 'badge-type-dvvs';
            else if (type === 'Лекція') typeClass = 'badge-type-lecture';
            else if (type === 'Практична') typeClass = 'badge-type-practical';
            else if (type === 'Лабораторна') typeClass = 'badge-type-lab';
            badges+=`<span class="badge badge-type ${typeClass}">${isExam ? '🎓 Іспит' : type}</span>`;
        }
        if(lesson.group) badges+=`<span class="badge badge-group">Підгрупа ${lesson.group}</span>`;
        if(isPotik) badges+=`<span class="badge badge-potik">Потік</span>`;
        if(lesson.isCollective&&!(lesson.isEng&&state.engTeacher!=='all')) badges+=`<span class="badge badge-group">Збірна група</span>`;
        if(lesson.isLocalCustom) badges+=`<span class="badge badge-local-custom">✨ Моя пара</span>`;
        if(lesson.isAdminCustom) badges+=`<span class="badge badge-admin-custom">📌 Групова пара</span>`;
        if(lesson.periodicity === 'numerator') badges+=`<span class="badge badge-numerator">Чисельник</span>`;
        else if(lesson.periodicity === 'denominator') badges+=`<span class="badge badge-denominator">Знаменник</span>`;

        const mod = findMod(dateStr, lesson.title);
        let cardExtra = '';
        let cardClasses = isExam ? 'lesson-card exam-card' : 'lesson-card';
        let topBadge = '', bottomExtras = '', timerData = '';

        if (mod) {
            if (mod.type === 'cancel') {
                cardClasses += ' cancelled';
                badges += `<span class="cancelled-badge">❌ Скасовано</span>`;
            } else if (mod.type === 'change') {
                cardClasses += ' modified';
                badges += `<span class="modified-badge">✏️ Змінено</span>`;
                const parts = [];
                if (mod.newTeacher) parts.push(`Викладач: ${escapeHtml(mod.newTeacher)}`);
                if (mod.newRoom) parts.push(`Ауд: ${escapeHtml(mod.newRoom)}`);
                if (mod.note) parts.push(escapeHtml(mod.note));
                if (parts.length) cardExtra += `<div class="mod-note">📋 ${parts.join(' · ')}</div>`;
            }
        }

        if(idx===currentLessonId && (!mod || mod.type !== 'cancel')) {
            cardClasses+=" current-lesson";
            topBadge=`<div class="current-badge">${isExam ? 'Іспит триває' : 'Триває зараз'}</div>`;
            bottomExtras=`<div class="live-timer-text"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>До кінця: <span id="live-time-val">--:--</span></div><div class="live-timer-wrapper"><div class="live-timer-progress" id="live-progress-bar"></div></div>`;
            timerData=`data-start="${timeToSeconds(lesson.start)}" data-end="${timeToSeconds(lesson.end)}" id="tracked-current"`;
        } else if(idx===nextLessonId && (!mod || mod.type !== 'cancel')) {
            cardClasses+=" next-lesson";
            topBadge=`<div class="next-badge" id="tracked-next" data-start="${timeToSeconds(lesson.start)}">Почнеться через --:--</div>`;
        }

        const anns = findLessonAnn(lesson.title);
        let annHtml = anns.map(a => `<div class="lesson-ann-note"><strong>📌 Оголошення</strong>${escapeHtml(a.text)}</div>`).join('');

        const displayTeacher = (mod && mod.newTeacher) ? mod.newTeacher : cleanTeacher;
        const rawLookupTeacher = (mod && mod.newTeacher) ? mod.newTeacher : (lesson.teacherFull || cleanTeacher);
        const displayRoom = (mod && mod.newRoom) ? mod.newRoom : lesson.room;

        return `<div class="${cardClasses}" ${timerData}>${topBadge}<div class="lesson-card-inner"><div class="time-block"><span class="time-start">${escapeHtml(lesson.start)}</span><span class="time-end">${escapeHtml(lesson.end)}</span></div><div class="info-block">${badges?`<div class="badges">${badges}</div>`:''}<h3 class="lesson-title">${escapeHtml(title)}</h3>${displayRoom?`<div class="lesson-meta lesson-meta-room">${ICONS.room}<span>${escapeHtml(displayRoom)}</span></div>`:''} ${displayTeacher?`<div class="lesson-meta lesson-meta-teacher clickable-teacher" data-teacher-lookup="${escapeHtml(rawLookupTeacher)}" title="Натисніть, щоб подивитись розклад викладача (${escapeHtml(lesson.teacherFull || displayTeacher)})">${ICONS.teacher}<span>${escapeHtml(displayTeacher)}</span></div>`:''}</div></div>${cardExtra}${annHtml}${bottomExtras}</div>`;
    }).join('');

    if(isTodayKyiv) {
        const lastEndS=timeToSeconds(filtered[filtered.length-1].end);
        if(nowSecs>lastEndS) {
            if (allExamsOnly) {
                const isLastExamToday = dateStr >= lastExamIso;
                html+=`<div class="all-done-message"><div class="all-done-icon">${isLastExamToday ? '❄️' : '🎉'}</div><div class="all-done-text"><h4>${isLastExamToday ? 'Сесію успішно закрито!' : 'Іспит на сьогодні завершено!'}</h4><p>${isLastExamToday ? 'Вітаємо з початком зимових канікул до 8 лютого!' : 'Можна перепочити перед наступним іспитом.'}</p></div>${isExamsTabVisible() ? `<button class="go-tomorrow-btn" onclick="switchToExamsTab()">Усі іспити →</button>` : ''}</div>`;
            } else {
                const isFri=dayIndex===5;
                const tt=isFri?'next_week':'tomorrow';const tx=isFri?'Наст. тиждень':'На завтра';
                html+=`<div class="all-done-message"><div class="all-done-icon">🎉</div><div class="all-done-text"><h4>На сьогодні все!</h4><p>Всі пари успішно завершено. Можна відпочивати.</p></div><button class="go-tomorrow-btn" onclick="document.querySelector('[data-tab=&quot;${tt}&quot;]').click()">${tx} →</button></div>`;
            }
        }
    }
    return html;
}

function renderWeek(monday) {
    const parity = getWeekParityInfo(monday);
    const monIso = localDateToIso(monday);
    const sunIso = localDateToIso(parity.sunday);
    const lastExamIso = getGroupLastExamIso();
    const weekInBreak = monIso <= WINTER_BREAK_END_ISO && sunIso >= EXAM_SESSION_START_ISO;
    const wholeWeekVacation = monIso > lastExamIso && sunIso <= WINTER_BREAK_END_ISO;

    const badgeTitle = weekInBreak
        ? (wholeWeekVacation ? '❄️ Зимові канікули' : '🎓 Екзаменаційна сесія')
        : parity.name;

    let html = `<div class="week-parity-card">` +
        `<div class="week-parity-badge ${parity.isNumerator ? 'num' : 'den'}">` +
        `<span class="week-parity-dot"></span>` +
        `<span class="week-parity-name">${badgeTitle}</span>` +
        `</div>` +
        `<div class="week-parity-range">${parity.rangeText}</div>` +
        `</div>`;

    if (wholeWeekVacation) {
        const refIso = localDateToIso(getKyivDate());
        const baseIso = refIso > monIso ? refIso : monIso;
        const daysToSem = Math.max(1, daysBetweenIso(baseIso, SECOND_SEMESTER_START_ISO));
        html += `<div class="winter-vacation-card">` +
            `<div class="exam-prep-icon">❄️</div>` +
            `<div class="exam-prep-title">Канікули після сесії</div>` +
            `<div class="exam-prep-sub">На цьому тижні пар та іспитів немає. Навчання у 2-му семестрі відновиться автоматично <strong>8 лютого</strong>.</div>` +
            `<div class="vacation-countdown-pill">🗓 До 2-го семестру: ${daysToSem} дн.</div>` +
            `</div>`;
        return html;
    }

    for(let i=0;i<7;i++){const d=new Date(monday);d.setDate(d.getDate()+i);if(i>=5&&!dayHasLessons(d))continue;html+=renderDayBlock(d,true,true);}
    return html;
}
function renderScheduleSkeleton() {
    return `
        <div class="skeleton-wrap">
            <div class="skeleton-header shimmer"></div>
            <div class="skeleton-card shimmer">
                <div class="skeleton-time"></div>
                <div class="skeleton-content">
                    <div class="skeleton-pill"></div>
                    <div class="skeleton-title"></div>
                    <div class="skeleton-meta"></div>
                </div>
            </div>
            <div class="skeleton-card shimmer">
                <div class="skeleton-time"></div>
                <div class="skeleton-content">
                    <div class="skeleton-pill"></div>
                    <div class="skeleton-title"></div>
                    <div class="skeleton-meta"></div>
                </div>
            </div>
            <div class="skeleton-card shimmer">
                <div class="skeleton-time"></div>
                <div class="skeleton-content">
                    <div class="skeleton-pill"></div>
                    <div class="skeleton-title"></div>
                    <div class="skeleton-meta"></div>
                </div>
            </div>
        </div>
    `;
}

function render() {
    if(!els.scheduleContainer) return;
    const examsBtn = document.getElementById('tab-btn-exams');
    const showExamsTab = isExamsTabVisible();
    if (examsBtn) {
        const cnt = getOfficialWinterExams(state.groupName).length;
        examsBtn.style.display = showExamsTab ? '' : 'none';
        examsBtn.textContent = cnt ? `🎓 Іспити (${cnt})` : '🎓 Іспити';
    }
    if (state.tab === 'exams' && !showExamsTab) {
        state.tab = 'today';
    }

    document.querySelectorAll('.day-btn').forEach(btn=>btn.classList.toggle('active',btn.dataset.tab===state.tab));
    updateWeekTabBadges();
    const activeDayBtn = els.daysNav ? els.daysNav.querySelector('.day-btn.active') : null;
    if (activeDayBtn && els.daysNav && els.daysNav.scrollWidth > els.daysNav.clientWidth) {
        const navRect = els.daysNav.getBoundingClientRect();
        const btnRect = activeDayBtn.getBoundingClientRect();
        if (btnRect.left < navRect.left || btnRect.right > navRect.right) {
            const scrollTarget = activeDayBtn.offsetLeft - (els.daysNav.clientWidth / 2) + (activeDayBtn.clientWidth / 2);
            els.daysNav.scrollTo({ left: scrollTarget, behavior: 'smooth' });
        }
    }
    if(!gSchedule) {
        els.scheduleContainer.innerHTML = gScheduleError
            ? `<div class="empty-state"><span>😕</span><p>${gScheduleError}</p><button class="go-tomorrow-btn" style="margin:16px auto 0;width:fit-content;" onclick="refreshSchedule(true)">Спробувати ще раз</button></div>`
            : renderScheduleSkeleton();
        renderDeadlines();
        return;
    }
    let html='';
    const nowKyiv=getKyivDate();
    const todayIso = localDateToIso(nowKyiv);
    if(state.tab==='today') html=renderDayBlock(nowKyiv,true,false);
    else if(state.tab==='tomorrow'){const t=new Date(nowKyiv);t.setDate(t.getDate()+1);html=renderDayBlock(t,true,false);}
    else if(state.tab==='exams') html=renderExamsTimeline();
    else if(state.tab==='this_week'){html=renderWeek(getLocalMonday(nowKyiv));}
    else if(state.tab==='next_week'){const nm=getLocalMonday(nowKyiv);nm.setDate(nm.getDate()+7);html=renderWeek(nm);}

    let sessionBanner = '';
    if (state.tab !== 'exams' && isInExamOrWinterBreak(todayIso)) {
        const officialExams = getOfficialWinterExams(state.groupName);
        const lastExamIso = getGroupLastExamIso();
        if (todayIso > lastExamIso) {
            sessionBanner = `<div class="session-status-banner vacation" ${showExamsTab ? 'onclick="switchToExamsTab()"' : ''}>` +
                `<div class="session-status-left"><span class="session-status-icon">❄️</span>` +
                `<div class="session-status-text"><div class="session-status-title">Зимові канікули · Сесію складено</div>` +
                `<div class="session-status-sub">Розклад 2-го семестру запрацює з 8 лютого</div></div></div>` +
                (showExamsTab ? `<span class="session-status-cta">Іспити ✓</span>` : '') +
                `</div>`;
        } else if (officialExams.length > 0) {
            sessionBanner = `<div class="session-status-banner" onclick="switchToExamsTab()">` +
                `<div class="session-status-left"><span class="session-status-icon">🎓</span>` +
                `<div class="session-status-text"><div class="session-status-title">Триває зимова екзаменаційна сесія</div>` +
                `<div class="session-status-sub">Звичайні пари знято · Канікули після останнього іспиту</div></div></div>` +
                `<span class="session-status-cta">Усі іспити (${officialExams.length}) →</span>` +
                `</div>`;
        }
    }

    const isOff = (!navigator.onLine) || (document.getElementById('offline-banner') && document.getElementById('offline-banner').classList.contains('show'));
    let offlineNotice = '';
    if (isOff) {
        const cachedInfo = window.getScheduleCacheInfo ? window.getScheduleCacheInfo() : null;
        let savedLabel = '';
        if (cachedInfo && cachedInfo.ts) {
            try {
                const cd = new Date(cachedInfo.ts);
                const isToday = cd.toDateString() === (new Date()).toDateString();
                const timeStr = cd.toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' });
                savedLabel = isToday ? `сьогодні о ${timeStr}` : `${cd.toLocaleDateString('uk-UA', { day: '2-digit', month: '2-digit' })} о ${timeStr}`;
            } catch(e) {}
        }
        offlineNotice = `
            <div class="offline-schedule-bar">
                <span>📶 Офлайн режим: розклад з пам'яті ${savedLabel ? '(' + savedLabel + ')' : ''}</span>
                <button type="button" onclick="refreshSchedule(true)">Оновити</button>
            </div>`;
    }

    const isOnline = navigator.onLine;
    const inBreakPeriod = isInExamOrWinterBreak(todayIso);
    const isNotPublished = !inBreakPeriod && gSchedule && (gSchedule.notPublished || (gSchedule.totalLessons === 0 && isOnline));
    const emptyMsg = (gSchedule.raw && (gSchedule.raw.message || gSchedule.raw.error))
        ? (gSchedule.raw.message || gSchedule.raw.error)
        : `У Деканаті розклад для групи ${state.groupName} ще не опублікований або відсутній на обраний період`;
    const notice = (!inBreakPeriod && (gSchedule.totalLessons === 0 || gSchedule.notPublished))
        ? `<div class="empty-state" style="margin-bottom:12px"><span>📭</span><p>${emptyMsg}</p></div>`
        : '';
    els.scheduleContainer.innerHTML = (isOff && !isNotPublished ? offlineNotice : '') + sessionBanner + notice + html;
    updateLiveTimers();
    renderDeadlines();
}

function updateLiveTimers() {
    if(state.tab!=='today') return;
    const now=getKyivDate();
    const nowSecs=now.getHours()*3600+now.getMinutes()*60+now.getSeconds();
    const cc=document.getElementById('tracked-current');
    if(cc){
        const start=parseInt(cc.dataset.start),end=parseInt(cc.dataset.end);
        if(nowSecs>end){render();return;}
        const elapsed=nowSecs-start,remaining=end-nowSecs;
        const pct=Math.min(100,Math.max(0,(elapsed/(end-start))*100));
        const tv=document.getElementById('live-time-val'),pb=document.getElementById('live-progress-bar');
        if(tv) tv.textContent=formatTimeLeft(remaining);
        if(pb) pb.style.width=`${pct}%`;
    }
    const nb=document.getElementById('tracked-next');
    if(nb){ const start=parseInt(nb.dataset.start); if(nowSecs>=start){render();return;} nb.textContent=`Почнеться через ${formatTimeLeft(start-nowSecs)}`; }
}

function renderDeadlines() {
    const section = document.getElementById('deadline-section');
    const list = document.getElementById('deadline-list');
    if (!section || !list) return;
    const now = new Date();
    const upcoming = gDeadlines.filter(d => new Date(d.datetime) > now).sort((a,b) => new Date(a.datetime)-new Date(b.datetime));
    if (upcoming.length === 0) { section.style.display = 'none'; return; }
    section.style.display = 'block';
    list.innerHTML = upcoming.slice(0,5).map(dl => {
        const diff = new Date(dl.datetime) - now;
        const hours = Math.floor(diff/3600000);
        const days = Math.floor(hours/24);
        let timeStr, urgency = 'ok';
        if (hours < 24) { timeStr = `⚡ Залишилось ${hours}г ${Math.floor((diff%3600000)/60000)}хв`; urgency = 'urgent'; }
        else if (days < 3) { timeStr = `⏳ Залишилось ${days}д ${hours%24}г`; urgency = 'soon'; }
        else { timeStr = `📅 Залишилось ${days} дн.`; }
        return `<div class="deadline-card ${urgency}"><div class="deadline-icon">${urgency==='urgent'?'🔴':urgency==='soon'?'🟡':'🟢'}</div><div class="deadline-body"><div class="deadline-title">${escapeHtml(dl.title)}</div><div class="deadline-subject">${escapeHtml(dl.subject)}</div><div class="deadline-timer ${urgency}">${timeStr}</div></div></div>`;
    }).join('');
}
