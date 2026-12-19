// Loaded only when the admin opens the panel.
export async function loadSystem(root, requestStats) {
    const refresh = root.querySelector('button');
    const status = root.querySelector('[role=status]');
    const panel=root.querySelector('[data-monitor]');
    panel?.replaceChildren();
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
            if (panel) renderMonitor(panel,p,d.now,reason);
            rows.push(['Ліміти Free','Зараз → прогноз на 00:00 UTC']);
            const quota = (label,value,limit)=>{
                const estimate=forecast(value,d.now);
                const ratio=(estimate??value)/limit;
                const percent=n=>(100*n/limit).toFixed(1)+'%';
                rows.push([label,fmt(value)+' ('+percent(value)+') → '+(estimate==null?'після 00:15':
                    fmt(estimate)+' ('+percent(estimate)+')'+(ratio>=1?' ⚠️':'')),ratio]);
            };
            quota('Workers · запуски',d.http+d.cron+d.consumed,100000);
            quota('KV · читання',d.reads,100000);
            quota('KV · записи',d.writes,1000);
            quota('KV · списки',d.lists,1000);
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
        panel?.replaceChildren();
        status.textContent = e.message;
    } finally { refresh.disabled = false; }
}

export function forecast(value,now) {
    const elapsed=now%86400000;
    return elapsed<900000 ? null : Math.round(value*86400000/elapsed);
}

function renderMonitor(panel,p,now,reason) {
    const node=(tag,text,cls)=>{
        const el=document.createElement(tag);
        if (cls) el.className=cls;
        if (text!=null) el.textContent=text;
        return el;
    };
    const stamp=ms=>new Date(ms).toLocaleString('uk-UA',{
        day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit',timeZone:'Europe/Kyiv'
    });
    const cards=node('div',null,'monitor-cards');
    for (const [label,count] of [['Активні',p.active],['На паузі',p.paused],['Відключені',p.disconnected]]) {
        const card=node('div');
        card.append(node('strong',count??'—'),node('span',label));
        cards.append(card);
    }
    const note=text=>node('div',text,'monitor-note');
    const avg=p.averageMs==null?'Очікуємо перевірок':(p.averageMs/1000).toLocaleString('uk-UA',{minimumFractionDigits:2,maximumFractionDigits:2})+' с';
    panel.append(cards,note('На паузі — до повторного входу. Відключені — раніше підключені за даними D1.'),
        node('strong','У середньому · '+avg),note('Успішні фонові перевірки від 00:00 UTC · '+(p.samples??0)),
        node('strong','Перевірки за 24 години'));
    const graph=node('div',null,'monitor-bars');
    const caption=note('');
    caption.setAttribute('aria-live','polite');
    const hours=new Map((p.activity||[]).map(row=>[row.hour,row]));
    const max=Math.max(1,...Array.from(hours.values(),r=>r.checks+r.failures));
    const current=Math.floor(now/3600000);
    for (let h=current-23;h<=current;h++) {
        const r=hours.get(h);
        const label=stamp(h*3600000)+(h===current?' · зараз':'')+' · '+(r?
            'успішні '+r.checks+', помилки '+r.failures+', сповіщення '+r.sent:'немає даних');
        const bar=node('button');
        bar.type='button';
        bar.title=label;
        bar.setAttribute('aria-label',label);
        if (r) {
            for (const n of [r.failures,r.checks]) {
                const fill=node('i');
                fill.style.height=n?'max(3px,'+(100*n/max)+'%)':'0';
                bar.append(fill);
            }
        }
        bar.onclick=()=>{
            graph.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed','false');
            bar.setAttribute('aria-pressed','true');
            caption.textContent=label;
        };
        bar.setAttribute('aria-pressed','false');
        graph.append(bar);
        if (h===current) bar.onclick();
    }
    panel.append(graph,caption,note('Обери годину за Києвом. Червоним позначено помилки.'));
    const history=node('details');
    history.append(node('summary','Техроботи й збої Деканату'));
    if (!p.incidents?.length) history.append(note('Поки немає записів'));
    else history.append(note('Останні 10 подій від моменту виявлення · Київ'));
    for (const row of p.incidents||[]) {
        const mins=Math.floor(((row.ended??now)-row.started)/60000);
        history.append(node('strong',reason(row.reason)+' · '+(mins<1?'<1':mins)+' хв'),
            note(stamp(row.started)+' → '+(row.ended?stamp(row.ended):'триває')));
    }
    panel.append(history);
}
