function populateEngSelect() {
    const select = document.getElementById('eng-select');
    const wrap = document.getElementById('eng-setting-group');
    if (!select || !wrap) return;
    const teachers = gSchedule ? gSchedule.engTeachers : [];
    wrap.style.display = teachers.length ? '' : 'none';
    select.innerHTML = '<option value="all">Усі викладачі</option>' + teachers.map(t => `<option value="${t.replace(/"/g, '&quot;')}">${shortTeacher(t)}</option>`).join('');
    select.value = teachers.includes(state.engTeacher) ? state.engTeacher : 'all';
}

const ICONS = {
    room: `<svg viewBox="0 0 24 24"><path d="M12 2L3 9v11h18V9l-9-7zm0 2.8L18 9v9h-3v-5H9v5H6V9l6-4.2z"/></svg>`,
    teacher: `<svg viewBox="0 0 24 24"><path d="M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z"/></svg>`
};

function hslToHex(h, s, l) {
    s /= 100; l /= 100;
    const a = s * Math.min(l, 1 - l);
    const f = n => { const k = (n + h / 30) % 12; const color = l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1); return Math.round(255 * color).toString(16).padStart(2, '0'); };
    return '#' + f(0) + f(8) + f(4);
}
function hueToColorData(hue) {
    const main  = hslToHex(hue, 85, 55);
    const hover = hslToHex(hue, 85, 45);
    const r = parseInt(main.slice(1,3),16), g = parseInt(main.slice(3,5),16), b = parseInt(main.slice(5,7),16);
    return {
        main, hover,
        light: `rgba(${r},${g},${b},0.12)`,
        btnBg: `linear-gradient(135deg,${main},${hover})`,
        btnShadow: `0 4px 14px rgba(${r},${g},${b},0.5)`
    };
}
function applyColor(k) {
    const c = k === 'custom' ? hueToColorData(parseInt(storage.get('custom_hue','220'))) : (colors[k] || colors['blue']);
    htmlEl.style.setProperty('--primary', c.main);
    htmlEl.style.setProperty('--primary-hover', c.hover);
    htmlEl.style.setProperty('--bg-blue', c.light);
    htmlEl.style.setProperty('--day-btn-active-bg', c.btnBg);
    htmlEl.style.setProperty('--day-btn-active-border', c.main);
    htmlEl.style.setProperty('--day-btn-active-shadow', c.btnShadow);
}
function applyCustomHue(hue) {
    storage.set('custom_hue', String(hue));
    state.color = 'custom';
    gset(state.scheduleGroup, 'color', 'custom');
    applyColor('custom');

    const cd = hueToColorData(hue);
    const dot = document.getElementById('hue-dot');
    const lbl = document.getElementById('hue-hex-label');
    if (dot) dot.style.background = cd.main;
    if (lbl) lbl.textContent = cd.main.toUpperCase();

    renderColorPicker();
}
function applyFontSize(size) {
    const map = { small:{title:'13px',meta:'11px',time:'15px',timeEnd:'11px',dayTitle:'16px'}, normal:{title:'15px',meta:'13px',time:'18px',timeEnd:'13px',dayTitle:'18px'}, large:{title:'18px',meta:'15px',time:'22px',timeEnd:'15px',dayTitle:'21px'} };
    const s = map[size] || map['normal'];
    htmlEl.style.setProperty('--fs-title',s.title); htmlEl.style.setProperty('--fs-meta',s.meta); htmlEl.style.setProperty('--fs-time',s.time); htmlEl.style.setProperty('--fs-time-end',s.timeEnd); htmlEl.style.setProperty('--fs-day-title',s.dayTitle);
}
function applyBodyClasses() {
    document.body.classList.toggle('glass-cards', state.glassCards);
    document.body.classList.toggle('compact', state.compact);
    document.body.classList.toggle('hide-teacher', !state.showTeacher);
    document.body.classList.toggle('hide-room', !state.showRoom);
    document.body.classList.toggle('simple-mode', state.simpleMode);
    document.body.classList.toggle('winter-snow-on', Boolean(state.winterSnow && !state.simpleMode));
    if (window.syncWinterSnow) window.syncWinterSnow();
}
function renderColorPicker() {
    const picker = document.getElementById('color-picker');
    const colorNames = { blue:'Синій', amber:'Бурштин', rose:'Малиновий', emerald:'Смарагд', purple:'Фіолет', pink:'Рожевий', cyan:'Блакитний', orange:'Помаранч', lime:'Лайм', red:'Червоний' };
    picker.style.cssText = 'display:grid;grid-template-columns:repeat(5,1fr);gap:8px;margin-top:8px;';
    picker.innerHTML = Object.keys(colors).map(key =>
        `<div class="color-circle ${state.color===key?'active':''}" style="background:${colors[key].btnBg||colors[key].main};border-radius:10px;width:auto;height:36px;position:relative;border:2px solid ${state.color===key?'var(--text-main)':'transparent'};cursor:pointer;display:flex;align-items:center;justify-content:center;" data-color="${key}" title="${colorNames[key]||key}">
            ${state.color===key?'<span style="font-size:14px;color:#fff;">✓</span>':''}
        </div>`
    ).join('');
    picker.querySelectorAll('.color-circle').forEach(c => {
        c.addEventListener('click', () => {
            state.color = c.dataset.color;
            gset(state.scheduleGroup,'color', state.color);
            applyColor(state.color);
            renderColorPicker();
            syncHueSliderUI();
            haptic('selection');
        });
    });
    syncHueSliderUI();
}
function syncHueSliderUI() {
    const slider = document.getElementById('hue-slider');
    const dot    = document.getElementById('hue-dot');
    const lbl    = document.getElementById('hue-hex-label');
    if (!slider) return;
    if (state.color === 'custom') {
        const hue = parseInt(storage.get('custom_hue','220'));
        slider.value = hue;
        const cd = hueToColorData(hue);
        if (dot) dot.style.background = cd.main;
        if (lbl) lbl.textContent = cd.main.toUpperCase();
    } else {

        const cd = colors[state.color] || colors['blue'];
        if (dot) dot.style.background = cd.main;
        if (lbl) lbl.textContent = '';

        const hueMap = {blue:220,amber:38,rose:346,emerald:160,purple:263,pink:330,cyan:191,orange:25,lime:85,red:0};
        slider.value = hueMap[state.color] || 220;
    }

    if (!slider._hueInited) {
        slider._hueInited = true;
        slider.addEventListener('input', () => applyCustomHue(parseInt(slider.value)));
    }
}

function initWinterSnow() {
    if (window._winterSnowInited) return;
    const canvas = document.getElementById('winter-snow-canvas');
    if (!canvas || !canvas.getContext) return;
    window._winterSnowInited = true;

    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return;

    const FRAME_MS = 33;
    const BUCKETS = 56;
    const reducedMotionMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

    let vw = window.innerWidth || 360;
    let vh = window.innerHeight || 640;
    let dpr = 1;
    let rafId = null;
    let lastTs = 0;
    let navRect = null;
    let ledgeLeft = 0;
    let ledgeRight = 0;
    let ledgeWidth = 0;
    let drift = new Float32Array(BUCKETS);
    let flakes = [];
    let sprite = null;
    let ledgeGrad = null;
    let isLightTheme = false;
    let resizeTimer = null;

    const edgeFactor = (t) => {
        if (t < 0.1) {
            const k = t / 0.1;
            return k * (2 - k);
        }
        if (t > 0.9) {
            const k = (1 - t) / 0.1;
            return k * (2 - k);
        }
        return 1;
    };

    const seedDrift = () => {
        for (let i = 0; i < BUCKETS; i++) {
            const t = i / (BUCKETS - 1);
            const wave =
                3.25 +
                0.78 * Math.sin(t * Math.PI * 5 + 0.4) +
                0.42 * Math.sin(t * Math.PI * 11 + 1.7) +
                0.22 * Math.cos(t * Math.PI * 19 + 0.9);
            const h = Math.max(2.2, Math.min(4.6, wave));
            drift[i] = h * edgeFactor(t);
        }
    };

    const makeFlake = (randomY = false) => ({
        x: Math.random() * vw,
        y: randomY ? Math.random() * vh : -6 - Math.random() * 14,
        r: 1.2 + Math.random() * 1.6,
        vy: 0.45 + Math.random() * 0.75,
        vx: (Math.random() - 0.5) * 0.36,
        phase: Math.random() * Math.PI * 2,
        phaseSpeed: 0.015 + Math.random() * 0.02,
        sway: 0.15 + Math.random() * 0.3,
        a: 0.35 + Math.random() * 0.55,
    });

    const syncFlakeCount = () => {
        const target = vw < 600 ? 24 : 34;
        while (flakes.length < target) flakes.push(makeFlake(true));
        if (flakes.length > target) flakes.length = target;
    };

    const buildStyleAssets = () => {
        isLightTheme = htmlEl.getAttribute('data-theme') === 'light';

        // Single pre-rendered 16x16 radial snowflake sprite (zero shadowBlur in loop)
        const s = document.createElement('canvas');
        s.width = 16;
        s.height = 16;
        const sctx = s.getContext('2d');
        const rg = sctx.createRadialGradient(8, 8, 0.5, 8, 8, 8);
        if (isLightTheme) {
            rg.addColorStop(0, 'rgba(255, 255, 255, 1)');
            rg.addColorStop(0.55, 'rgba(207, 232, 255, 0.95)');
            rg.addColorStop(0.82, 'rgba(147, 197, 253, 0.55)');
            rg.addColorStop(1, 'rgba(147, 197, 253, 0)');
        } else {
            rg.addColorStop(0, 'rgba(255, 255, 255, 1)');
            rg.addColorStop(0.5, 'rgba(241, 245, 249, 0.88)');
            rg.addColorStop(1, 'rgba(219, 234, 254, 0)');
        }
        sctx.fillStyle = rg;
        sctx.fillRect(0, 0, 16, 16);
        sprite = s;

        if (navRect) {
            const g = ctx.createLinearGradient(0, navRect.top - 7, 0, navRect.top + 3);
            if (isLightTheme) {
                g.addColorStop(0, '#ffffff');
                g.addColorStop(1, '#cfe8ff');
            } else {
                g.addColorStop(0, '#ffffff');
                g.addColorStop(1, '#dbeafe');
            }
            ledgeGrad = g;
        } else {
            ledgeGrad = null;
        }
    };

    const measureLayout = (reseed = false) => {
        vw = window.innerWidth || 360;
        vh = window.innerHeight || 640;
        dpr = Math.min(window.devicePixelRatio || 1, 1.5);
        canvas.width = Math.round(vw * dpr);
        canvas.height = Math.round(vh * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        const navEl = document.querySelector('.bottom-nav');
        if (navEl) {
            const r = navEl.getBoundingClientRect();
            if (r.width > 20 && r.height > 0) {
                navRect = { left: r.left, right: r.right, top: r.top, width: r.width };
                ledgeLeft = navRect.left + 8;
                ledgeRight = navRect.right - 8;
                ledgeWidth = Math.max(1, ledgeRight - ledgeLeft);
            } else {
                navRect = null;
            }
        } else {
            navRect = null;
        }

        if (reseed || !drift.length) seedDrift();
        syncFlakeCount();
        buildStyleAssets();
    };

    const shouldRun = () => {
        if (document.hidden) return false;
        if (!state.winterSnow || state.simpleMode) return false;
        const explicitPref = gget(state.scheduleGroup, 'winter_snow', null);
        if (explicitPref === null && reducedMotionMQ && reducedMotionMQ.matches) return false;
        return true;
    };

    const clearCanvas = () => {
        ctx.clearRect(0, 0, vw, vh);
    };

    const drawLedge = () => {
        if (!navRect || ledgeWidth <= 4) return;
        const baseY = navRect.top + 2.2;
        const step = ledgeWidth / (BUCKETS - 1);

        ctx.save();
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.moveTo(ledgeLeft, baseY);

        let prevX = ledgeLeft;
        let prevY = baseY - drift[0];
        ctx.lineTo(prevX, prevY);

        for (let i = 1; i < BUCKETS - 1; i++) {
            const x = ledgeLeft + i * step;
            const y = baseY - drift[i];
            const midX = (prevX + x) * 0.5;
            const midY = (prevY + y) * 0.5;
            ctx.quadraticCurveTo(prevX, prevY, midX, midY);
            prevX = x;
            prevY = y;
        }

        const lastY = baseY - drift[BUCKETS - 1];
        ctx.quadraticCurveTo(prevX, prevY, ledgeRight, lastY);
        ctx.lineTo(ledgeRight, baseY);
        ctx.closePath();

        ctx.fillStyle = ledgeGrad || (isLightTheme ? '#cfe8ff' : '#dbeafe');
        ctx.fill();

        // Stroke only the upper crest for crisp separation without darkening the bottom seam
        ctx.beginPath();
        prevX = ledgeLeft;
        prevY = baseY - drift[0];
        ctx.moveTo(prevX, prevY);
        for (let i = 1; i < BUCKETS - 1; i++) {
            const x = ledgeLeft + i * step;
            const y = baseY - drift[i];
            const midX = (prevX + x) * 0.5;
            const midY = (prevY + y) * 0.5;
            ctx.quadraticCurveTo(prevX, prevY, midX, midY);
            prevX = x;
            prevY = y;
        }
        ctx.quadraticCurveTo(prevX, prevY, ledgeRight, lastY);

        if (isLightTheme) {
            ctx.strokeStyle = 'rgba(147, 197, 253, 0.8)';
            ctx.lineWidth = 1;
        } else {
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
            ctx.lineWidth = 0.75;
        }
        ctx.stroke();
        ctx.restore();
    };

    const stop = () => {
        if (rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
        }
    };

    const tick = (ts) => {
        if (!shouldRun()) {
            stop();
            clearCanvas();
            return;
        }
        rafId = requestAnimationFrame(tick);
        if (ts - lastTs < FRAME_MS) return;
        const dtScale = lastTs ? Math.min(2, (ts - lastTs) / 16.667) : 1;
        lastTs = ts;

        ctx.clearRect(0, 0, vw, vh);

        const hasLedge = Boolean(navRect && ledgeWidth > 4);
        for (let i = 0; i < flakes.length; i++) {
            const f = flakes[i];
            f.phase += f.phaseSpeed * dtScale;
            f.x += (f.vx + Math.sin(f.phase) * f.sway) * dtScale;
            f.y += f.vy * dtScale;

            if (f.x < -8) f.x = vw + 8;
            else if (f.x > vw + 8) f.x = -8;

            if (hasLedge && f.x >= ledgeLeft && f.x <= ledgeRight) {
                const bi = Math.max(0, Math.min(BUCKETS - 1, Math.round(((f.x - ledgeLeft) / ledgeWidth) * (BUCKETS - 1))));
                if (f.y >= navRect.top + 1.5 - drift[bi]) {
                    const edge = edgeFactor(bi / (BUCKETS - 1));
                    const cap = 7.5 * edge;
                    drift[bi] = Math.min(cap, drift[bi] + 0.22 * edge);
                    if (bi - 1 >= 0) {
                        const e1 = edgeFactor((bi - 1) / (BUCKETS - 1));
                        drift[bi - 1] = Math.min(7.5 * e1, drift[bi - 1] + 0.11 * e1);
                    }
                    if (bi + 1 < BUCKETS) {
                        const e1 = edgeFactor((bi + 1) / (BUCKETS - 1));
                        drift[bi + 1] = Math.min(7.5 * e1, drift[bi + 1] + 0.11 * e1);
                    }
                    if (bi - 2 >= 0) {
                        const e2 = edgeFactor((bi - 2) / (BUCKETS - 1));
                        drift[bi - 2] = Math.min(7.5 * e2, drift[bi - 2] + 0.04 * e2);
                    }
                    if (bi + 2 < BUCKETS) {
                        const e2 = edgeFactor((bi + 2) / (BUCKETS - 1));
                        drift[bi + 2] = Math.min(7.5 * e2, drift[bi + 2] + 0.04 * e2);
                    }
                    f.x = Math.random() * vw;
                    f.y = -6 - Math.random() * 14;
                }
            } else if (f.y > vh + 10) {
                f.x = Math.random() * vw;
                f.y = -6 - Math.random() * 14;
            }

            if (sprite) {
                const d = f.r * 2.4;
                ctx.globalAlpha = f.a;
                ctx.drawImage(sprite, f.x - d * 0.5, f.y - d * 0.5, d, d);
            }
        }
        ctx.globalAlpha = 1;
        drawLedge();
    };

    const start = () => {
        if (rafId !== null) return;
        lastTs = 0;
        rafId = requestAnimationFrame(tick);
    };

    const syncWinterSnow = () => {
        if (shouldRun()) {
            if (!navRect) measureLayout(true);
            start();
        } else {
            stop();
            clearCanvas();
        }
    };

    const refreshWinterSnowStyle = () => {
        buildStyleAssets();
        if (shouldRun()) start();
    };

    window.syncWinterSnow = syncWinterSnow;
    window.refreshWinterSnowStyle = refreshWinterSnowStyle;

    const onResize = () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
            measureLayout(false);
        }, 150);
    };

    window.addEventListener('resize', onResize, { passive: true });
    window.addEventListener('orientationchange', onResize, { passive: true });
    document.addEventListener('visibilitychange', syncWinterSnow);
    if (reducedMotionMQ && typeof reducedMotionMQ.addEventListener === 'function') {
        reducedMotionMQ.addEventListener('change', syncWinterSnow);
    }

    measureLayout(true);
    syncWinterSnow();
}
