let dekanatAbsencesChartInstance = null;
let currentAbsencesPeriod = 'month';
let currentAbsencesAnalytics = null;

const UA_MONTH_NAMES = [
    '', 'Січень', 'Лютий', 'Березень', 'Квітень', 'Травень', 'Червень',
    'Липень', 'Серпень', 'Вересень', 'Жовтень', 'Листопад', 'Грудень'
];
const UA_MONTH_SHORT = [
    '', 'Січ', 'Лют', 'Бер', 'Кві', 'Тра', 'Чер',
    'Лип', 'Сер', 'Вер', 'Жов', 'Лис', 'Гру'
];

function parseDekanatDate(dateStr) {
    if (!dateStr || typeof dateStr !== 'string') return null;
    const parts = dateStr.trim().split('.');
    if (parts.length < 2) return null;
    const day = parseInt(parts[0], 10);
    const month = parseInt(parts[1], 10);
    if (isNaN(day) || isNaN(month) || month < 1 || month > 12 || day < 1 || day > 31) return null;

    let year;
    if (parts.length >= 3 && parts[2].length >= 2) {
        year = parts[2].length === 2 ? 2000 + parseInt(parts[2], 10) : parseInt(parts[2], 10);
    } else {
        const now = new Date();
        const curYear = now.getFullYear();
        const curMonth = now.getMonth() + 1;
        if (curMonth >= 8) {
            year = month >= 8 ? curYear : curYear + 1;
        } else {
            year = month >= 8 ? curYear - 1 : curYear;
        }
    }
    return new Date(year, month - 1, day);
}

function pluralizeAbsences(n) {
    const abs = Math.abs(Number(n) || 0) % 100;
    const d = abs % 10;
    if (abs > 10 && abs < 20) return 'пропусків';
    if (d > 1 && d < 5) return 'пропуски';
    if (d === 1) return 'пропуск';
    return 'пропусків';
}

function computeAbsencesAnalytics(subjects) {
    let totalAbsences = 0;
    const allAbsences = [];

    (subjects || []).forEach(s => {
        (s.grades || []).forEach(g => {
            const isAbs = !!(g.isAbsence || g.value === 'Н' || g.value === 'н' || String(g.value).toUpperCase() === 'Н');
            if (isAbs) {
                totalAbsences++;
                const dateObj = parseDekanatDate(g.date);
                allAbsences.push({
                    subject: s.subject,
                    dateStr: g.date,
                    dateObj,
                    category: g.category
                });
            }
        });
    });

    const monthMap = new Map();
    const weekMap = new Map();

    allAbsences.forEach(item => {
        if (item.dateObj) {
            const y = item.dateObj.getFullYear();
            const m = item.dateObj.getMonth() + 1;
            const monthKey = `${y}-${String(m).padStart(2, '0')}`;
            if (!monthMap.has(monthKey)) {
                monthMap.set(monthKey, {
                    label: `${UA_MONTH_NAMES[m]} ${y}`,
                    shortLabel: UA_MONTH_SHORT[m],
                    year: y,
                    month: m,
                    count: 0
                });
            }
            monthMap.get(monthKey).count++;

            const d = new Date(item.dateObj);
            const dayOfWeek = d.getDay();
            const diffToMon = (dayOfWeek === 0 ? -6 : 1) - dayOfWeek;
            const monday = new Date(d);
            monday.setDate(d.getDate() + diffToMon);
            monday.setHours(0, 0, 0, 0);

            const sunday = new Date(monday);
            sunday.setDate(monday.getDate() + 6);

            const pad = num => String(num).padStart(2, '0');
            const weekKey = `${monday.getFullYear()}-${pad(monday.getMonth()+1)}-${pad(monday.getDate())}`;
            const weekLabel = `${pad(monday.getDate())}.${pad(monday.getMonth()+1)}–${pad(sunday.getDate())}.${pad(sunday.getMonth()+1)}`;

            if (!weekMap.has(weekKey)) {
                weekMap.set(weekKey, {
                    label: weekLabel,
                    ts: monday.getTime(),
                    count: 0
                });
            }
            weekMap.get(weekKey).count++;
        } else {
            const noDateKey = 'undated';
            if (!monthMap.has(noDateKey)) {
                monthMap.set(noDateKey, {
                    label: 'Без дати',
                    shortLabel: 'Без дати',
                    year: 9999,
                    month: 99,
                    count: 0
                });
            }
            monthMap.get(noDateKey).count++;

            if (!weekMap.has(noDateKey)) {
                weekMap.set(noDateKey, {
                    label: 'Без дати',
                    ts: 9999999999999,
                    count: 0
                });
            }
            weekMap.get(noDateKey).count++;
        }
    });

    const sortedMonthKeys = Array.from(monthMap.keys()).sort();
    const monthLabels = sortedMonthKeys.map(k => monthMap.get(k).label);
    const monthCounts = sortedMonthKeys.map(k => monthMap.get(k).count);

    const sortedWeekKeys = Array.from(weekMap.keys()).sort((a, b) => (weekMap.get(a).ts || 0) - (weekMap.get(b).ts || 0));
    const weekLabels = sortedWeekKeys.map(k => weekMap.get(k).label);
    const weekCounts = sortedWeekKeys.map(k => weekMap.get(k).count);

    return {
        totalAbsences,
        byMonth: { labels: monthLabels, counts: monthCounts },
        byWeek: { labels: weekLabels, counts: weekCounts }
    };
}

async function renderDekanatAbsencesChart(analytics, period = 'month') {
    const card = document.getElementById('grades-absences-card');
    const canvas = document.getElementById('grades-absences-canvas');
    const chartWrap = document.getElementById('grades-absences-chart-wrap');
    const emptyEl = document.getElementById('grades-absences-empty');
    const summaryEl = document.getElementById('grades-absences-summary');

    if (!card || !canvas) return;
    card.style.display = 'block';

    const total = (analytics && analytics.totalAbsences) || 0;
    if (summaryEl) {
        summaryEl.textContent = `${total} ${pluralizeAbsences(total)} за семестр`;
    }

    if (total === 0) {
        if (chartWrap) chartWrap.style.display = 'none';
        if (emptyEl) emptyEl.style.display = 'block';
        if (dekanatAbsencesChartInstance) {
            dekanatAbsencesChartInstance.destroy();
            dekanatAbsencesChartInstance = null;
        }
        return;
    }

    if (chartWrap) chartWrap.style.display = 'block';
    if (emptyEl) emptyEl.style.display = 'none';
    try { await window.ensureChartJs(); } catch { return; }

    const dataGroup = period === 'week' ? analytics.byWeek : analytics.byMonth;
    const labels = dataGroup.labels;
    const counts = dataGroup.counts;

    const isDark = document.documentElement.getAttribute('data-theme') !== 'light';
    const gridColor = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.08)';
    const textColor = isDark ? '#94a3b8' : '#64748b';

    if (dekanatAbsencesChartInstance) {
        dekanatAbsencesChartInstance.destroy();
        dekanatAbsencesChartInstance = null;
    }

    const maxVal = Math.max(...counts, 2);

    dekanatAbsencesChartInstance = new Chart(canvas, {
        type: 'bar',
        data: {
            labels: labels,
            datasets: [{
                label: 'Пропуски (Н)',
                data: counts,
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
            animation: {
                duration: 400,
                easing: 'easeOutQuart'
            },
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        title: items => items[0]?.label || '',
                        label: item => ` ${item.raw} ${pluralizeAbsences(item.raw)}`
                    },
                    padding: 10,
                    cornerRadius: 10
                }
            },
            scales: {
                x: {
                    grid: { color: gridColor },
                    ticks: {
                        color: textColor,
                        font: { size: 11, weight: '600' }
                    }
                },
                y: {
                    beginAtZero: true,
                    suggestedMax: maxVal + 1,
                    grid: { color: gridColor },
                    ticks: {
                        color: textColor,
                        font: { size: 11, weight: '600' },
                        stepSize: 1,
                        precision: 0
                    }
                }
            }
        }
    });
}
