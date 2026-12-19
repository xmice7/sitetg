// Loaded only when the admin opens the panel.
export async function loadSystem(root, requestStats) {
    const refresh = root.querySelector('button');
    const status = root.querySelector('[role=status]');
    const details = root.querySelector('dl');
    refresh.onclick = () => loadSystem(root, requestStats);
    refresh.disabled = true;
    status.textContent = 'Завантаження…';
    try {
        const r = await requestStats();
        if (!r.ok) throw Error(r.status === 403 ? 'Потрібен вхід адміністратора' : 'Статистика недоступна');
        const d = await r.json();
        const time = ms => ms ? new Date(ms).toLocaleTimeString('uk-UA', {
            hour:'2-digit', minute:'2-digit', timeZone:'Europe/Kyiv'
        }) : '—';
        const rows = [
            ['Останній запуск за Києвом',time(d.lastCron)],
            ['Остання успішна перевірка',time(d.lastCheck)],
            ['Фонові перевірки', d.checks],
            ['Ручні оновлення',d.manual],
            ['Помилки перевірки',d.failures],
            ['Доставлені сповіщення',d.sent],
            ['HTTP-запити',d.http],
            ['Запуски за розкладом',d.cron],
            ['KV · читання / записи',d.reads.toLocaleString('uk-UA')+' / '+d.writes.toLocaleString('uk-UA')],
            ['KV · запити списків',d.lists],
            ['Черга · додано / отримано',d.queued+' / '+d.consumed],
            ['Запити повтору',d.retried],
            ['Firestore · перевірка', d.firebase ? (d.firebase.ok?'Доступ є · ':'Помилка · ')+time(d.firebase.checked) : 'Очікуємо'],
            ['Worker → Firestore · від 00:00 UTC', ''],
            ['Читання / записи / видалення', [d.fbRead,d.fbWrite,d.fbDelete].map(n=>n??'—').join(' / ')]
        ];
        details.replaceChildren();
        for (const [label,value] of rows) {
            const dt = document.createElement('dt'), dd = document.createElement('dd');
            dt.textContent = label;
            dd.textContent = value.toLocaleString('uk-UA');
            details.append(dt,dd);
        }
        status.textContent = d.until_ms > d.now ? 'Уповільнено до '+time(d.until_ms) :
            !d.lastCron ? 'Очікуємо запуску' : d.now-d.lastCron > 180000 ? 'Затримка запуску' :
            d.streak ? 'Є помилки перевірки' : 'Розклад працює';
    } catch (e) {
        details.replaceChildren();
        status.textContent = e.message;
    } finally { refresh.disabled = false; }
}
