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
        const p=d.portal;
        if (p) {
            const fmt = n=>Number(n).toLocaleString('uk-UA');
            const reason = code=>({
                DEKANAT_MAINTENANCE:'Технічні роботи', AUTH_INVALID_CREDENTIALS:'Відмова у вході',
                PLAN_NO_SESSION:'Немає сесії', PLAN_ELECTIVE:'Вибіркові дисципліни',
                PLAN_SECTION:'Розділ плану', PARTIAL_SUBJECT:'Неповні оцінки',
                network:'Помилка мережі', maintenance:'Технічні роботи', no_form:'Немає форми входу'
            })[code] || code;
            const state=p.state==='down'?'🔴 '+reason(p.reason):p.failures?'🟠 Повторна спроба':
                p.state==='up'?'🟢 Доступний':'Очікуємо';
            rows.unshift(['Деканат ЛНУ',state],['Перевірено / наступна спроба',time(p.checked)+' / '+time(p.next_probe+5000)],
                ['D1 · моніторинг','🟢 Працює'],['Підключено студентів',p.total],
                ['Успішно за 24 год',p.recent+' / '+p.total],
                ['Сповіщення адміну',p.pendingAlerts?'Очікують · '+p.pendingAlerts:'Черга порожня']);
            if (p.remaining) rows.splice(2,0,['Відновлення · групи', (20-p.remaining)+' / 20']);
            for (const item of p.errors) rows.push([reason(item.reason),item.n]);
            const quota = (label,value,limit)=>rows.push([label,fmt(value)+' · '+(100*value/limit).toFixed(1)+'%',value/limit]);
            quota('Workers · запуски',d.http+d.cron+d.consumed,100000);
            quota('KV · читання',d.reads,100000);
            quota('KV · записи',d.writes,1000);
            quota('Queues · операції',2*d.queued+d.consumed,10000);
        }
        details.replaceChildren();
        for (const [label,value,ratio] of rows) {
            const dt = document.createElement('dt'), dd = document.createElement('dd');
            dt.textContent = label;
            dd.textContent = value.toLocaleString('uk-UA');
            if (ratio!=null) {
                const meter=document.createElement('progress');
                meter.max=1;
                meter.value=Math.min(1,ratio);
                meter.setAttribute('aria-label',label);
                meter.style.accentColor=ratio>=0.85?'#dc4545':ratio>=0.7?'#d88b14':'var(--primary)';
                dd.append(meter);
            }
            details.append(dt,dd);
        }
        status.textContent = p?.state==='down' ? 'Перевірки призупинено з '+time(p.changed)+' · повтор кожні 5 хв' :
            p?.remaining ? 'Відновлюємо перевірки всіх студентів' :
            d.until_ms > d.now ? 'Уповільнено до '+time(d.until_ms) :
            !d.lastCron ? 'Очікуємо запуску' : d.now-d.lastCron > 180000 ? 'Затримка запуску' :
            d.streak ? 'Є помилки перевірки' : 'Розклад працює';
    } catch (e) {
        details.replaceChildren();
        status.textContent = e.message;
    } finally { refresh.disabled = false; }
}
