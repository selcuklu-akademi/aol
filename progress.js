(function () {
    'use strict';

    // =========================================================================
    // AÇIK LİSE SINAV ATÖLYESİ | GELİŞİM & KIYASLAMA MOTORU (progress.js)
    // Birden fazla deneme sınavını yerel olarak arşivler, sınıf ve öğrenci bazlı
    // yükseliş/düşüş grafiklerini, PDF ve Excel gelişim raporlarını üretir.
    // =========================================================================

    const ARCHIVE_KEY = 'selcuklu_aol_exam_archive_v1';

    const pState = {
        initialized: false,
        exams: [], // [{ id, title, dateStr, dormitoryName, savedAt, enabled, records }]
        filter: 'all', // 'all' | 'up' | 'down' | 'crossed' | 'flat'
        sortBy: 'latest', // 'latest' | 'gain' | 'drop' | 'name'
        search: '',
        activeModalStudent: null
    };

    const pEls = {};

    function getBridge() {
        return window.aolAppBridge || null;
    }

    function showToast(msg, type = 'info') {
        getBridge()?.showToast?.(msg, type);
    }

    function esc(s) {
        return String(s ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function fmtDec(num) {
        return Number(num || 0).toFixed(1).replace('.', ',');
    }

    function normalizeStudentKey(name) {
        return String(name || '')
            .toLocaleLowerCase('tr-TR')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function normalizeCourseKey(name) {
        return String(name || '')
            .toLocaleLowerCase('tr-TR')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function loadArchive() {
        try {
            const raw = localStorage.getItem(ARCHIVE_KEY);
            if (!raw) return [];
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                return parsed.filter(ex => ex && Array.isArray(ex.records) && ex.records.length > 0);
            }
        } catch (_) {}
        return [];
    }

    function saveArchive() {
        try {
            localStorage.setItem(ARCHIVE_KEY, JSON.stringify(pState.exams));
        } catch (err) {
            console.warn('Sınav arşivi kaydedilemedi:', err);
            showToast('Tarayıcı depolama alanı dolu olabilir; eski sınavları temizleyebilirsiniz.', 'warning');
        }
        updateArchiveBadge();
    }

    function updateArchiveBadge() {
        const badge = document.getElementById('tab-progress-count');
        if (!badge) return;
        const cnt = pState.exams.length;
        badge.textContent = String(cnt);
        badge.classList.toggle('hidden', cnt === 0);
    }

    function sanitizeRecordList(rawList, fallbackDorm, fallbackDate) {
        const out = [];
        let seq = 1;
        for (const r of (rawList || [])) {
            if (!r || !Array.isArray(r.results) || r.results.length === 0) continue;
            const results = r.results
                .filter(x => x && x.courseName)
                .map(x => ({
                    courseName: String(x.courseName).trim(),
                    correct: Number(x.correct) || 0,
                    wrong: Number(x.wrong) || 0,
                    empty: Number(x.empty) || 0,
                    score: Number(x.score) || 0
                }));
            if (results.length === 0) continue;
            const studentName = String(r.studentName || `Öğrenci #${seq++}`).trim();
            const totalCorrect = results.reduce((s, x) => s + x.correct, 0);
            const totalWrong = results.reduce((s, x) => s + x.wrong, 0);
            const totalEmpty = results.reduce((s, x) => s + x.empty, 0);
            const avgScore = Math.round(results.reduce((s, x) => s + x.score, 0) / results.length);
            const passedCount = results.filter(x => x.score >= 50).length;
            const bridge = getBridge();
            const isIhl = bridge?.isIhlCourseList ? bridge.isIhlCourseList(results) : false;
            const getCr = bridge?.getCourseCredit || (() => 2);
            const earnedCredits = results.reduce((s, x) => s + (x.score >= 50 ? getCr(x.courseName, isIhl) : 0), 0);
            const totalCredits = results.reduce((s, x) => s + getCr(x.courseName, isIhl), 0);
            out.push({
                key: normalizeStudentKey(studentName),
                studentName,
                dormitoryName: String(r.dormitoryName || fallbackDorm || '').trim().toLocaleUpperCase('tr-TR'),
                dateStr: r.dateStr || fallbackDate || '',
                results,
                totalCorrect,
                totalWrong,
                totalEmpty,
                avgScore,
                passedCount,
                totalCourses: results.length,
                earnedCredits,
                totalCredits
            });
        }
        return out;
    }

    function sortExamRecordsFair(records) {
        return [...records].sort((a, b) => {
            const rateA = a.totalCourses > 0 ? a.passedCount / a.totalCourses : 0;
            const rateB = b.totalCourses > 0 ? b.passedCount / b.totalCourses : 0;
            if (Math.abs(rateB - rateA) > 1e-6) return rateB - rateA;
            if (b.avgScore !== a.avgScore) return b.avgScore - a.avgScore;
            if (b.totalCorrect !== a.totalCorrect) return b.totalCorrect - a.totalCorrect;
            return a.studentName.localeCompare(b.studentName, 'tr');
        });
    }

    // =========================================================================
    // 1. ARŞİVE KAYDETME & .TXT / .JSON PAKETLERDEN ÇOKLU SINAV YÜKLEME
    // =========================================================================

    function saveCurrentOMRToArchive() {
        const bridge = getBridge();
        const recs = bridge?.getOmrClassRecords ? bridge.getOmrClassRecords() : [];
        if (!recs || recs.length === 0) {
            showToast('Arşive kaydetmek için önce Optik Okuyucu\'da en az 1 öğrenci okutun.', 'warning');
            return;
        }
        const dateStr = recs[0]?.dateStr || new Date().toLocaleDateString('tr-TR', { day: '2-digit', month: '2-digit', year: 'numeric' });
        const defaultTitle = `${pState.exams.length + 1}. Deneme (${dateStr})`;
        const title = window.prompt('Bu sınavı gelişim kıyaslama arşivine hangi adla kaydedelim?', defaultTitle);
        if (title === null) return;
        const cleanTitle = title.trim() || defaultTitle;
        const dormTitle = (recs.find(r => r.dormitoryName)?.dormitoryName || bridge?.state?.dormitoryName || '').trim().toLocaleUpperCase('tr-TR');

        const cleanRecords = sanitizeRecordList(recs, dormTitle, dateStr);
        pState.exams.push({
            id: `ex_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            title: cleanTitle,
            dateStr,
            dormitoryName: dormTitle,
            savedAt: new Date().toISOString(),
            enabled: true,
            records: cleanRecords
        });
        saveArchive();
        renderAll();
        showToast(`"${cleanTitle}" (${cleanRecords.length} öğrenci) Gelişim & Kıyaslama arşivine kaydedildi!`, 'success');
        bridge?.trackEvent?.('gelisim_sinav_kaydedildi', { talebe_sayisi: cleanRecords.length, toplam_sinav: pState.exams.length });
    }

    async function importExamFilesToArchive(fileList) {
        const files = Array.from(fileList || []).filter(f => /\.(txt|json)$/i.test(f.name) || f.type === 'text/plain' || f.type === 'application/json');
        if (files.length === 0) {
            showToast('Lütfen geçerli .txt veya .json sınav sonuç dosyaları seçin.', 'warning');
            return;
        }

        // Doğal sıralama (Deneme 1, Deneme 2, ...)
        files.sort((a, b) => a.name.localeCompare(b.name, 'tr', { numeric: true }));

        let addedExams = 0;
        let failedFiles = 0;

        for (const file of files) {
            try {
                const parsed = JSON.parse(await file.text());

                // 1) Çoklu sınav arşivi yedeği ise tüm sınavları ekle
                if (parsed && parsed.format === 'selcuklu-omr-archive-v1' && Array.isArray(parsed.exams)) {
                    for (const ex of parsed.exams) {
                        const cleanRecs = sanitizeRecordList(ex.records, ex.dormitoryName, ex.dateStr);
                        if (cleanRecs.length === 0) continue;
                        pState.exams.push({
                            id: `ex_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                            title: String(ex.title || `${pState.exams.length + 1}. Deneme`).trim(),
                            dateStr: ex.dateStr || '',
                            dormitoryName: String(ex.dormitoryName || '').trim().toLocaleUpperCase('tr-TR'),
                            savedAt: ex.savedAt || new Date().toISOString(),
                            enabled: true,
                            records: cleanRecs
                        });
                        addedExams++;
                    }
                    continue;
                }

                // 2) Tek sınav sonuç paketi (.txt / .json)
                const recArr = Array.isArray(parsed)
                    ? parsed
                    : (parsed && Array.isArray(parsed.records) ? parsed.records : null);
                if (!recArr || recArr.length === 0) {
                    failedFiles++;
                    continue;
                }
                const dateStr = (parsed && parsed.dateStr) || recArr[0]?.dateStr || new Date().toLocaleDateString('tr-TR', { day: '2-digit', month: '2-digit', year: 'numeric' });
                const dormTitle = String((parsed && parsed.dormitoryName) || recArr.find(r => r.dormitoryName)?.dormitoryName || '').trim().toLocaleUpperCase('tr-TR');
                const cleanRecs = sanitizeRecordList(recArr, dormTitle, dateStr);
                if (cleanRecs.length === 0) {
                    failedFiles++;
                    continue;
                }
                const cleanFileTitle = file.name
                    .replace(/\.(txt|json)$/i, '')
                    .replace(/Optik\s*Sonuç\s*Paketi/i, '')
                    .replace(/\(\d+\s*Öğrenci\)/i, '')
                    .replace(/^[\s\-–—]+|[\s\-–—]+$/g, '')
                    .trim();
                const title = cleanFileTitle && cleanFileTitle.length >= 3
                    ? `${pState.exams.length + 1}. Deneme • ${cleanFileTitle.slice(0, 26)}`
                    : `${pState.exams.length + 1}. Deneme (${dateStr})`;

                pState.exams.push({
                    id: `ex_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                    title,
                    dateStr,
                    dormitoryName: dormTitle,
                    savedAt: new Date().toISOString(),
                    enabled: true,
                    records: cleanRecs
                });
                addedExams++;
            } catch (err) {
                console.warn('Sınav dosyası okunamadı:', file.name, err);
                failedFiles++;
            }
        }

        if (addedExams === 0) {
            showToast('Seçilen dosyalarda geçerli sınav sonuç kaydı bulunamadı.', 'error');
            return;
        }

        saveArchive();
        renderAll();
        const warn = failedFiles > 0 ? ` (${failedFiles} geçersiz dosya atlandı)` : '';
        showToast(`${addedExams} deneme sınavı kıyaslama arşivine eklendi!${warn}`, 'success');
    }

    function backupFullArchive() {
        if (pState.exams.length === 0) {
            showToast('Yedeklenecek kayıtlı sınav bulunmuyor.', 'warning');
            return;
        }
        const payload = {
            format: 'selcuklu-omr-archive-v1',
            version: 1,
            exportedAt: new Date().toISOString(),
            exams: pState.exams
        };
        const blob = new Blob([JSON.stringify(payload)], { type: 'text/plain;charset=utf-8' });
        const stamp = new Date().toLocaleDateString('tr-TR', { day: '2-digit', month: '2-digit', year: 'numeric' });
        const fileName = `${stamp} - Gelisim_Kiyaslama_Arsivi (${pState.exams.length} Sinav).txt`;
        const bridge = getBridge();
        if (bridge && typeof bridge.presentExportOutput === 'function') {
            bridge.presentExportOutput({
                title: `Gelişim Arşiv Yedeği (${pState.exams.length} Sınav)`,
                files: [{ name: fileName, blob, mime: 'text/plain' }],
                toastMessage: `${pState.exams.length} sınavlık gelişim arşivi yedeklendi!`
            });
        } else {
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = fileName;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 4000);
        }
    }

    // =========================================================================
    // 2. KIYASLAMA & İSTATİSTİK HESAPLAMA MOTORU
    // =========================================================================

    function computeComparisonModel() {
        const activeExams = pState.exams.filter(ex => ex.enabled !== false);
        const examStats = [];
        const studentMap = new Map();

        activeExams.forEach((ex, exIdx) => {
            const sorted = sortExamRecordsFair(ex.records || []);
            const rankByKey = new Map();
            sorted.forEach((rec, rIdx) => rankByKey.set(rec.key, rIdx + 1));

            const avg = sorted.length > 0
                ? sorted.reduce((s, r) => s + r.avgScore, 0) / sorted.length
                : 0;
            const passRate = sorted.length > 0
                ? (sorted.filter(r => r.avgScore >= 50).length / sorted.length) * 100
                : 0;

            examStats.push({
                id: ex.id,
                title: ex.title,
                dateStr: ex.dateStr,
                dormitoryName: ex.dormitoryName,
                count: sorted.length,
                avg,
                passRate
            });

            for (const rec of sorted) {
                if (!studentMap.has(rec.key)) {
                    studentMap.set(rec.key, {
                        key: rec.key,
                        studentName: rec.studentName,
                        dormitoryName: rec.dormitoryName || ex.dormitoryName || '',
                        scoresByExam: new Array(activeExams.length).fill(null),
                        ranksByExam: new Array(activeExams.length).fill(null),
                        recordsByExam: new Array(activeExams.length).fill(null)
                    });
                }
                const st = studentMap.get(rec.key);
                st.studentName = rec.studentName; // en güncel yazımı koru
                if (rec.dormitoryName) st.dormitoryName = rec.dormitoryName;
                st.scoresByExam[exIdx] = rec.avgScore;
                st.ranksByExam[exIdx] = rankByKey.get(rec.key) || null;
                st.recordsByExam[exIdx] = rec;
            }
        });

        const students = [];
        for (const st of studentMap.values()) {
            const attendedIdx = [];
            st.scoresByExam.forEach((sc, i) => { if (sc !== null) attendedIdx.push(i); });
            const firstIdx = attendedIdx[0];
            const lastIdx = attendedIdx[attendedIdx.length - 1];
            const prevIdx = attendedIdx.length >= 2 ? attendedIdx[attendedIdx.length - 2] : null;

            const firstScore = firstIdx !== undefined ? st.scoresByExam[firstIdx] : 0;
            const lastScore = lastIdx !== undefined ? st.scoresByExam[lastIdx] : 0;
            const prevScore = prevIdx !== null ? st.scoresByExam[prevIdx] : null;

            // Fark: en az 2 sınava girdiyse son sınav - bir önceki sınav (genel başlangıç-son farkı da saklanır)
            const diffLast = prevScore !== null ? (lastScore - prevScore) : null;
            const diffOverall = attendedIdx.length >= 2 ? (lastScore - firstScore) : null;

            const lastRank = lastIdx !== undefined ? st.ranksByExam[lastIdx] : null;
            const prevRank = prevIdx !== null ? st.ranksByExam[prevIdx] : null;
            // Pozitif rankDiff = sırası yükseldi (örn. 12. → 5. = +7 sıra yükseldi)
            const rankDiff = (prevRank !== null && lastRank !== null) ? (prevRank - lastRank) : null;

            const crossedPass = (prevScore !== null && prevScore < 50 && lastScore >= 50);

            students.push({
                ...st,
                attendedCount: attendedIdx.length,
                firstScore,
                prevScore,
                lastScore,
                diffLast,
                diffOverall,
                prevRank,
                lastRank,
                rankDiff,
                crossedPass
            });
        }

        // KPI özetleri
        const comparable = students.filter(s => s.diffLast !== null);
        const upList = comparable.filter(s => s.diffLast > 0);
        const downList = comparable.filter(s => s.diffLast < 0);
        const crossedList = comparable.filter(s => s.crossedPass);
        const topGainer = [...upList].sort((a, b) => b.diffLast - a.diffLast)[0] || null;

        const firstExamAvg = examStats.length > 0 ? examStats[0].avg : 0;
        const lastExamAvg = examStats.length > 0 ? examStats[examStats.length - 1].avg : 0;
        const classAvgDelta = examStats.length >= 2 ? (lastExamAvg - firstExamAvg) : null;

        return {
            activeExams,
            examStats,
            students,
            comparableCount: comparable.length,
            upCount: upList.length,
            downCount: downList.length,
            crossedCount: crossedList.length,
            topGainer,
            firstExamAvg,
            lastExamAvg,
            classAvgDelta
        };
    }

    // =========================================================================
    // 3. GRAFİK ÇİZİM MOTORU (CANVAS — DIŞ KÜTÜPHANESİZ, PDF UYUMLU)
    // =========================================================================

    function drawTrendChartOnCanvas(canvas, labels, values, opts = {}) {
        if (!canvas) return;
        const dpr = opts.scale || Math.max(2, window.devicePixelRatio || 2);
        const cssW = opts.width || canvas.clientWidth || 640;
        const cssH = opts.height || 210;
        canvas.width = Math.round(cssW * dpr);
        canvas.height = Math.round(cssH * dpr);
        const ctx = canvas.getContext('2d');
        ctx.scale(dpr, dpr);

        const W = cssW;
        const H = cssH;
        const padL = 38;
        const padR = 24;
        const padT = 26;
        const padB = 34;
        const plotW = Math.max(40, W - padL - padR);
        const plotH = Math.max(40, H - padT - padB);

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, W, H);

        // Yatay kılavuz çizgileri (0, 25, 50, 75, 100)
        ctx.font = '600 10px "Segoe UI", Arial, sans-serif';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        [0, 25, 50, 75, 100].forEach(val => {
            const y = padT + plotH - (val / 100) * plotH;
            ctx.beginPath();
            ctx.moveTo(padL, y);
            ctx.lineTo(W - padR, y);
            if (val === 50) {
                ctx.setLineDash([5, 4]);
                ctx.strokeStyle = '#f59e0b';
                ctx.lineWidth = 1.4;
            } else {
                ctx.setLineDash([]);
                ctx.strokeStyle = '#e2e8f0';
                ctx.lineWidth = 1;
            }
            ctx.stroke();
            ctx.setLineDash([]);

            ctx.fillStyle = val === 50 ? '#b45309' : '#94a3b8';
            ctx.fillText(String(val), padL - 7, y);
        });

        // 50 baraj etiketi
        const passY = padT + plotH * 0.5;
        ctx.fillStyle = '#b45309';
        ctx.textAlign = 'right';
        ctx.font = 'bold 9px "Segoe UI", Arial, sans-serif';
        ctx.fillText('Geçme Barajı (50)', W - padR, passY - 7);

        if (!values || values.length === 0) return;

        const pts = values.map((v, i) => {
            const x = values.length === 1
                ? padL + plotW / 2
                : padL + (i / (values.length - 1)) * plotW;
            const y = v === null ? null : (padT + plotH - (Math.max(0, Math.min(100, v)) / 100) * plotH);
            return { x, y, v, label: labels[i] || `${i + 1}. Sınav` };
        });

        const validPts = pts.filter(p => p.y !== null);
        if (validPts.length >= 2) {
            // Alt alan yumuşak gradyan dolgusu
            const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
            const accentHex = opts.accent || '#2563eb';
            grad.addColorStop(0, accentHex === '#be123c' ? 'rgba(190,18,60,0.18)' : 'rgba(37,99,235,0.18)');
            grad.addColorStop(1, 'rgba(37,99,235,0.01)');

            ctx.beginPath();
            ctx.moveTo(validPts[0].x, padT + plotH);
            validPts.forEach(p => ctx.lineTo(p.x, p.y));
            ctx.lineTo(validPts[validPts.length - 1].x, padT + plotH);
            ctx.closePath();
            ctx.fillStyle = grad;
            ctx.fill();

            // Ana çizgi
            ctx.beginPath();
            validPts.forEach((p, idx) => idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y));
            ctx.strokeStyle = accentHex;
            ctx.lineWidth = 2.8;
            ctx.lineJoin = 'round';
            ctx.lineCap = 'round';
            ctx.stroke();
        }

        // Noktalar + Değer Etiketleri + X ekseni isimleri
        pts.forEach((p) => {
            ctx.textAlign = 'center';
            ctx.textBaseline = 'top';
            ctx.fillStyle = '#475569';
            ctx.font = '600 10px "Segoe UI", Arial, sans-serif';
            const shortLbl = p.label.length > 18 ? p.label.slice(0, 17) + '…' : p.label;
            ctx.fillText(shortLbl, p.x, padT + plotH + 10);

            if (p.y === null) return;

            const pass = p.v >= 50;
            ctx.beginPath();
            ctx.arc(p.x, p.y, 5.5, 0, Math.PI * 2);
            ctx.fillStyle = '#ffffff';
            ctx.fill();
            ctx.lineWidth = 3;
            ctx.strokeStyle = pass ? '#059669' : '#e11d48';
            ctx.stroke();

            ctx.fillStyle = '#0f172a';
            ctx.textBaseline = 'bottom';
            ctx.font = '800 11px "Segoe UI", Arial, sans-serif';
            ctx.fillText(Number.isInteger(p.v) ? String(p.v) : fmtDec(p.v), p.x, p.y - 9);
        });
    }

    // =========================================================================
    // 4. ARAYÜZ ÇİZİMİ (ZAMAN ÇİZELGESİ, KPI, GRAFİK, 60 ÖĞRENCİLİK TABLO)
    // =========================================================================

    function renderAll() {
        updateArchiveBadge();
        const hasExams = pState.exams.length > 0;
        pEls.emptyBox?.classList.toggle('hidden', hasExams);
        pEls.dashboard?.classList.toggle('hidden', !hasExams);

        // Optik Okuyucu'da mevcut kayıt varsa hızlı "Bugünkü Sınavı Arşive Ekle" şeridini göster
        const bridge = getBridge();
        const liveCount = bridge?.getOmrClassRecords ? bridge.getOmrClassRecords().length : 0;
        if (pEls.liveCaptureBar) {
            pEls.liveCaptureBar.classList.toggle('hidden', liveCount === 0);
            if (pEls.liveCaptureLabel) {
                pEls.liveCaptureLabel.textContent = `Optik Okuyucu'da şu an ${liveCount} öğrencilik aktif sınav var — tek tıkla kıyaslama arşivine ekleyebilirsiniz.`;
            }
        }

        if (!hasExams) return;

        renderExamTimeline();
        const model = computeComparisonModel();
        renderKPIs(model);
        renderComparisonTable(model);

        requestAnimationFrame(() => {
            drawTrendChartOnCanvas(
                pEls.trendCanvas,
                model.examStats.map(e => e.title),
                model.examStats.map(e => Number(e.avg.toFixed(1))),
                { height: 205, accent: '#2563eb' }
            );
        });

        if (typeof lucide !== 'undefined') {
            try { lucide.createIcons(); } catch (_) {}
        }
    }

    function renderExamTimeline() {
        if (!pEls.examStrip) return;
        pEls.examStrip.innerHTML = pState.exams.map((ex, idx) => {
            const avg = ex.records.length > 0
                ? (ex.records.reduce((s, r) => s + r.avgScore, 0) / ex.records.length).toFixed(1).replace('.', ',')
                : '0,0';
            const active = ex.enabled !== false;
            return `
                <div class="rounded-xl border-2 px-3 py-2 flex items-center gap-2 transition ${active ? 'bg-white border-rose-200 shadow-2xs' : 'bg-slate-50 border-slate-200 opacity-60'}">
                    <input type="checkbox" data-prog-toggle="${ex.id}" ${active ? 'checked' : ''} class="w-4 h-4 accent-rose-600 rounded cursor-pointer shrink-0" title="Kıyaslamaya dahil et / çıkar">
                    <div class="min-w-0">
                        <div class="text-xs font-extrabold text-slate-900 truncate max-w-[180px]" title="${esc(ex.title)}">${esc(ex.title)}</div>
                        <div class="text-[10.5px] text-slate-500">${ex.records.length} öğrenci • Ort: <strong class="text-slate-700">${avg}</strong></div>
                    </div>
                    <div class="flex items-center gap-0.5 ml-1 shrink-0">
                        ${idx > 0 ? `<button type="button" data-prog-move="${ex.id}" data-dir="-1" title="Sola al" class="w-6 h-6 rounded-md hover:bg-slate-100 text-slate-500 text-xs font-bold">‹</button>` : ''}
                        ${idx < pState.exams.length - 1 ? `<button type="button" data-prog-move="${ex.id}" data-dir="1" title="Sağa al" class="w-6 h-6 rounded-md hover:bg-slate-100 text-slate-500 text-xs font-bold">›</button>` : ''}
                        <button type="button" data-prog-rename="${ex.id}" title="Sınav adını düzenle" class="w-6 h-6 rounded-md hover:bg-blue-50 text-slate-500 hover:text-blue-600 text-xs">✎</button>
                        <button type="button" data-prog-del="${ex.id}" title="Arşivden sil" class="w-6 h-6 rounded-md hover:bg-rose-50 text-slate-400 hover:text-rose-600 text-xs font-bold">×</button>
                    </div>
                </div>`;
        }).join('');
    }

    function renderKPIs(model) {
        if (pEls.kpiAvgVal) {
            if (model.examStats.length >= 2) {
                const delta = model.classAvgDelta;
                const sign = delta > 0 ? '▲ +' : (delta < 0 ? '▼ ' : '= ');
                const cls = delta > 0 ? 'text-emerald-700 bg-emerald-100' : (delta < 0 ? 'text-rose-700 bg-rose-100' : 'text-slate-700 bg-slate-100');
                pEls.kpiAvgVal.innerHTML = `${fmtDec(model.firstExamAvg)} → ${fmtDec(model.lastExamAvg)} <span class="text-xs font-extrabold px-2 py-0.5 rounded-full ${cls} align-middle">${sign}${fmtDec(Math.abs(delta))}</span>`;
            } else {
                pEls.kpiAvgVal.textContent = `${fmtDec(model.lastExamAvg)} Puan`;
            }
        }
        if (pEls.kpiAvgSub) {
            pEls.kpiAvgSub.textContent = model.examStats.length >= 2
                ? `${model.examStats.length} sınavlık sınıf ortalaması değişimi`
                : 'Kıyaslama için 2. bir sınav ekleyin';
        }

        if (pEls.kpiUpVal) {
            pEls.kpiUpVal.textContent = model.comparableCount > 0
                ? `${model.upCount} / ${model.comparableCount}`
                : '—';
        }
        if (pEls.kpiUpSub) {
            const pct = model.comparableCount > 0 ? Math.round((model.upCount / model.comparableCount) * 100) : 0;
            pEls.kpiUpSub.textContent = model.comparableCount > 0
                ? `%${pct} öğrenci puanını yükseltti`
                : 'En az 2 sınav gerekli';
        }

        if (pEls.kpiStarVal) {
            pEls.kpiStarVal.textContent = model.topGainer ? `+${model.topGainer.diffLast} Puan` : '—';
        }
        if (pEls.kpiStarSub) {
            pEls.kpiStarSub.textContent = model.topGainer
                ? `${model.topGainer.studentName} (${model.topGainer.prevScore} → ${model.topGainer.lastScore})`
                : 'Yükseliş verisi bekleniyor';
        }

        if (pEls.kpiCrossVal) {
            pEls.kpiCrossVal.textContent = `${model.crossedCount} Öğrenci`;
        }
        if (pEls.kpiCrossSub) {
            pEls.kpiCrossSub.textContent = model.downCount > 0
                ? `${model.downCount} öğrencide düşüş tespit edildi`
                : '50 geçme barajını yeni aşanlar';
        }

        // Tek sınav uyarısı
        pEls.needSecondHint?.classList.toggle('hidden', model.examStats.length >= 2);
    }

    function getFilteredSortedStudents(model) {
        let list = [...model.students];
        const q = pState.search.trim().toLocaleLowerCase('tr-TR');
        if (q) {
            list = list.filter(s => s.studentName.toLocaleLowerCase('tr-TR').includes(q));
        }
        if (pState.filter === 'up') list = list.filter(s => s.diffLast !== null && s.diffLast > 0);
        else if (pState.filter === 'down') list = list.filter(s => s.diffLast !== null && s.diffLast < 0);
        else if (pState.filter === 'crossed') list = list.filter(s => s.crossedPass);
        else if (pState.filter === 'flat') list = list.filter(s => s.diffLast === null || s.diffLast === 0);

        if (pState.sortBy === 'gain') {
            list.sort((a, b) => (b.diffLast ?? -999) - (a.diffLast ?? -999) || b.lastScore - a.lastScore);
        } else if (pState.sortBy === 'drop') {
            list.sort((a, b) => (a.diffLast ?? 999) - (b.diffLast ?? 999) || a.lastScore - b.lastScore);
        } else if (pState.sortBy === 'name') {
            list.sort((a, b) => a.studentName.localeCompare(b.studentName, 'tr'));
        } else {
            list.sort((a, b) => b.lastScore - a.lastScore || (b.diffLast ?? -999) - (a.diffLast ?? -999));
        }
        return list;
    }

    function renderComparisonTable(model) {
        if (!pEls.thead || !pEls.tbody) return;

        // Filtre buton renklerini güncelle
        document.querySelectorAll('[data-prog-filter]').forEach(btn => {
            const act = btn.getAttribute('data-prog-filter') === pState.filter;
            btn.className = act
                ? 'px-2.5 py-1.5 rounded-lg bg-rose-600 text-white text-[11px] font-bold shadow-2xs transition'
                : 'px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 text-[11px] font-semibold transition';
        });

        const examCols = model.examStats;
        pEls.thead.innerHTML = `
            <tr class="border-b border-slate-200 text-slate-500 bg-slate-50/80">
                <th class="py-2.5 px-2 text-center font-bold w-10">#</th>
                <th class="py-2.5 px-2.5 font-bold text-left">Öğrenci Adı Soyadı</th>
                ${examCols.map((ex, i) => `<th class="py-2.5 px-2 text-center font-bold whitespace-nowrap" title="${esc(ex.title)}">${esc(ex.title.length > 14 ? ex.title.slice(0, 13) + '…' : ex.title)}</th>`).join('')}
                <th class="py-2.5 px-2 text-center font-bold">Puan Farkı</th>
                <th class="py-2.5 px-2 text-center font-bold">Sıra Farkı</th>
                <th class="py-2.5 px-2.5 text-right font-bold">Gelişim</th>
            </tr>`;

        const rows = getFilteredSortedStudents(model);
        if (rows.length === 0) {
            pEls.tbody.innerHTML = `<tr><td colspan="${examCols.length + 5}" class="py-8 text-center text-xs text-slate-400">Bu filtreye uyan öğrenci bulunamadı.</td></tr>`;
            return;
        }

        pEls.tbody.innerHTML = rows.map((st, idx) => {
            const diffHtml = st.diffLast === null
                ? `<span class="text-[11px] text-slate-400">Tek sınav</span>`
                : (st.diffLast > 0
                    ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-extrabold bg-emerald-100 text-emerald-700">▲ +${st.diffLast}</span>`
                    : (st.diffLast < 0
                        ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-extrabold bg-rose-100 text-rose-700">▼ ${st.diffLast}</span>`
                        : `<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-slate-100 text-slate-600">= 0</span>`));

            const rankHtml = st.rankDiff === null
                ? `<span class="text-[11px] text-slate-400">${st.lastRank ? `${st.lastRank}.` : '—'}</span>`
                : (st.rankDiff > 0
                    ? `<span class="text-[11px] font-bold text-emerald-700">${st.prevRank}.→${st.lastRank}. (▲+${st.rankDiff})</span>`
                    : (st.rankDiff < 0
                        ? `<span class="text-[11px] font-bold text-rose-600">${st.prevRank}.→${st.lastRank}. (▼${st.rankDiff})</span>`
                        : `<span class="text-[11px] text-slate-500">${st.lastRank}. (=)</span>`));

            const scoreCells = st.scoresByExam.map(sc => {
                if (sc === null) return `<td class="py-2 px-2 text-center text-slate-300">—</td>`;
                const cls = sc >= 50 ? 'text-emerald-700 font-extrabold' : 'text-rose-600 font-extrabold';
                return `<td class="py-2 px-2 text-center ${cls}">${sc}</td>`;
            }).join('');

            const crossPill = st.crossedPass
                ? `<span class="ml-1 text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800" title="50 geçme barajını yeni aştı">🎯 Barajı Aştı</span>`
                : '';

            return `
                <tr class="hover:bg-rose-50/40 transition border-b border-slate-100">
                    <td class="py-2 px-2 text-center text-xs font-bold text-slate-500">${idx + 1}</td>
                    <td class="py-2 px-2.5 text-xs font-bold text-slate-800">
                        <button type="button" data-prog-student="${esc(st.key)}" class="hover:text-rose-700 hover:underline text-left">${esc(st.studentName)}</button>
                        ${crossPill}
                    </td>
                    ${scoreCells}
                    <td class="py-2 px-2 text-center">${diffHtml}</td>
                    <td class="py-2 px-2 text-center whitespace-nowrap">${rankHtml}</td>
                    <td class="py-2 px-2.5 text-right whitespace-nowrap">
                        <button type="button" data-prog-student="${esc(st.key)}" class="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-600 text-rose-700 hover:text-white border border-rose-200 text-[11px] font-bold transition">İncele / PDF</button>
                    </td>
                </tr>`;
        }).join('');
    }

    // =========================================================================
    // 5. BİREYSEL GELİŞİM KARNESİ MODALI & PDF / WHATSAPP ÇIKTISI
    // =========================================================================

    function buildStudentCourseProgression(student, activeExams) {
        const map = new Map();
        activeExams.forEach((ex, exIdx) => {
            const rec = student.recordsByExam[exIdx];
            if (!rec) return;
            for (const c of (rec.results || [])) {
                const ck = normalizeCourseKey(c.courseName);
                if (!map.has(ck)) {
                    map.set(ck, { courseName: c.courseName, entries: [] });
                }
                map.get(ck).entries.push({ examTitle: ex.title, score: c.score });
            }
        });
        return Array.from(map.values()).map(item => {
            const first = item.entries[0];
            const last = item.entries[item.entries.length - 1];
            const delta = item.entries.length >= 2 ? (last.score - first.score) : null;
            return { ...item, firstScore: first.score, lastScore: last.score, delta };
        }).sort((a, b) => (b.entries.length - a.entries.length) || ((b.delta ?? -999) - (a.delta ?? -999)));
    }

    function openStudentModal(studentKey) {
        const model = computeComparisonModel();
        const st = model.students.find(s => s.key === studentKey);
        if (!st || !pEls.studentModal) return;

        pState.activeModalStudent = { student: st, activeExams: model.activeExams };

        if (pEls.stModalName) pEls.stModalName.textContent = st.studentName;
        if (pEls.stModalMeta) {
            const diffTxt = st.diffLast === null
                ? `Son Puan: ${st.lastScore}`
                : `Son Değişim: ${st.diffLast > 0 ? '+' : ''}${st.diffLast} Puan (${st.prevScore} → ${st.lastScore})`;
            pEls.stModalMeta.textContent = `${st.attendedCount} denemeye katıldı • ${diffTxt}`;
        }

        // Bireysel Ders Gelişim Tablosu
        const courseProg = buildStudentCourseProgression(st, model.activeExams);
        if (pEls.stModalCourses) {
            pEls.stModalCourses.innerHTML = courseProg.map(cp => {
                const histStr = cp.entries.map(e => `${e.score}`).join(' → ');
                const badge = cp.delta === null
                    ? `<span class="text-[10.5px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">${cp.lastScore} Puan</span>`
                    : (cp.delta > 0
                        ? `<span class="text-[10.5px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700">▲ +${cp.delta}</span>`
                        : (cp.delta < 0
                            ? `<span class="text-[10.5px] font-extrabold px-2 py-0.5 rounded-full bg-rose-100 text-rose-700">▼ ${cp.delta}</span>`
                            : `<span class="text-[10.5px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">= 0</span>`));
                return `
                    <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs">
                        <span class="font-bold text-slate-800 truncate">${esc(cp.courseName)}</span>
                        <div class="flex items-center gap-2 shrink-0">
                            <span class="text-slate-600 font-semibold">${histStr}</span>
                            ${badge}
                        </div>
                    </div>`;
            }).join('');
        }

        // Yorum kutusu
        if (pEls.stModalComment) {
            const firstName = st.studentName.split(' ')[0];
            let comment = '';
            if (st.diffLast === null) {
                comment = `${firstName} şu ana kadar 1 deneme sınavına katıldı (${st.lastScore} puan). Bir sonraki deneme eklendiğinde puan ve sıralama gelişimi burada grafikle kıyaslanacaktır.`;
            } else if (st.diffLast >= 8) {
                comment = `Harika bir çıkış ${firstName}! Önceki denemeye göre puanını +${st.diffLast} puan yükselterek ${st.lastScore} puana çıkardın. Bu istikrarlı çalışma çok güzel sonuç veriyor.`;
            } else if (st.diffLast > 0) {
                comment = `Tebrikler ${firstName}, düzenli bir yükseliş içindesin (+${st.diffLast} puan). Eksik kalan 1-2 derse odaklanırsan sıçrama daha da büyüyecektir.`;
            } else if (st.diffLast === 0) {
                comment = `${firstName}, puanını (${st.lastScore}) korudun. Yanlış yapılan konuların kısa bir tekrarıyla bir sonraki denemede yukarı doğru ivme yakalayabilirsin.`;
            } else {
                comment = `${firstName}, bu denemede ${Math.abs(st.diffLast)} puanlık bir düşüş görünüyor (${st.prevScore} → ${st.lastScore}). Hangi derslerde puan kaybı olduğuna bakıp kısa bir tekrar planı yapalım.`;
            }
            pEls.stModalComment.textContent = comment;
        }

        pEls.studentModal.classList.remove('hidden');

        requestAnimationFrame(() => {
            drawTrendChartOnCanvas(
                pEls.stModalCanvas,
                model.activeExams.map(e => e.title),
                st.scoresByExam,
                { height: 185, accent: '#be123c' }
            );
        });
    }

    function exportStudentProgressPDF() {
        const ctxData = pState.activeModalStudent;
        if (!ctxData || typeof window.jspdf === 'undefined') return;
        const { student: st, activeExams } = ctxData;
        const { jsPDF } = window.jspdf;
        const scale = 2.5;
        const W = Math.round(595 * scale);
        const H = Math.round(842 * scale);
        const cnv = document.createElement('canvas');
        cnv.width = W;
        cnv.height = H;
        const ctx = cnv.getContext('2d');
        const m = 34 * scale;
        const contentW = W - m * 2;

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, W, H);

        // Üst şerit
        ctx.fillStyle = '#1e3a8a';
        ctx.fillRect(m, 24 * scale, contentW, 56 * scale);

        const bridge = getBridge();
        if (bridge?.drawEmblem) {
            bridge.drawEmblem(ctx, m + 12 * scale, 32 * scale, 40 * scale);
        }

        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.font = `800 ${Math.round(13.5 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText('BİREYSEL GELİŞİM VE KIYASLAMA KARNESİ', m + 62 * scale, 44 * scale);

        ctx.fillStyle = '#bfdbfe';
        ctx.font = `600 ${Math.round(8.8 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText(st.dormitoryName ? `${st.dormitoryName}  •  Açık Lise Deneme Gelişim Takibi` : 'Açık Lise Deneme Gelişim Takibi', m + 62 * scale, 63 * scale);

        // Öğrenci Bilgi Kutusu
        let curY = 96 * scale;
        ctx.fillStyle = '#f8fafc';
        ctx.fillRect(m, curY, contentW, 40 * scale);
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = 1 * scale;
        ctx.strokeRect(m, curY, contentW, 40 * scale);

        ctx.fillStyle = '#64748b';
        ctx.font = `700 ${Math.round(7.8 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText('ÖĞRENCİ ADI SOYADI', m + 12 * scale, curY + 12 * scale);
        ctx.fillStyle = '#0f172a';
        ctx.font = `800 ${Math.round(13 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText(st.studentName, m + 12 * scale, curY + 28 * scale);

        if (st.diffLast !== null) {
            const diffLbl = st.diffLast > 0 ? `YÜKSELİŞ: +${st.diffLast} PUAN` : (st.diffLast < 0 ? `DEĞİŞİM: ${st.diffLast} PUAN` : 'DEĞİŞİM: SABİT');
            const bg = st.diffLast > 0 ? '#dcfce7' : (st.diffLast < 0 ? '#ffe4e6' : '#f1f5f9');
            const fg = st.diffLast > 0 ? '#15803d' : (st.diffLast < 0 ? '#be123c' : '#475569');
            ctx.font = `800 ${Math.round(9 * scale)}px "Segoe UI", Arial, sans-serif`;
            const bw = ctx.measureText(diffLbl).width + 20 * scale;
            ctx.fillStyle = bg;
            ctx.fillRect(W - m - 10 * scale - bw, curY + 9 * scale, bw, 22 * scale);
            ctx.fillStyle = fg;
            ctx.textAlign = 'center';
            ctx.fillText(diffLbl, W - m - 10 * scale - bw / 2, curY + 20 * scale);
        }

        // Bireysel Grafik
        curY += 54 * scale;
        ctx.fillStyle = '#0f172a';
        ctx.textAlign = 'left';
        ctx.font = `800 ${Math.round(10 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText('DENEMELERE GÖRE PUAN GRAFİĞİ', m, curY);
        curY += 10 * scale;

        const chartCnv = document.createElement('canvas');
        drawTrendChartOnCanvas(chartCnv, activeExams.map(e => e.title), st.scoresByExam, {
            width: 527,
            height: 175,
            scale,
            accent: '#be123c'
        });
        ctx.drawImage(chartCnv, m, curY, contentW, 175 * scale);
        ctx.strokeStyle = '#e2e8f0';
        ctx.strokeRect(m, curY, contentW, 175 * scale);

        // Sınav Geçmişi Tablosu
        curY += 192 * scale;
        ctx.fillStyle = '#0f172a';
        ctx.font = `800 ${Math.round(10 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText('SINAV GEÇMİŞİ VE SIRALAMA', m, curY);
        curY += 10 * scale;

        const thH = 22 * scale;
        ctx.fillStyle = '#1e293b';
        ctx.fillRect(m, curY, contentW, thH);
        ctx.fillStyle = '#ffffff';
        ctx.font = `700 ${Math.round(8.2 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText('Deneme Adı', m + 10 * scale, curY + thH / 2);
        ctx.textAlign = 'center';
        ctx.fillText('Ders / Geçilen', m + 280 * scale, curY + thH / 2);
        ctx.fillText('Sınıf Sırası', m + 380 * scale, curY + thH / 2);
        ctx.fillText('Ortalama', m + 470 * scale, curY + thH / 2);
        curY += thH;

        const rowH = 21 * scale;
        activeExams.forEach((ex, i) => {
            const rec = st.recordsByExam[i];
            ctx.fillStyle = i % 2 === 0 ? '#ffffff' : '#f8fafc';
            ctx.fillRect(m, curY, contentW, rowH);
            ctx.strokeStyle = '#e2e8f0';
            ctx.strokeRect(m, curY, contentW, rowH);

            const midY = curY + rowH / 2;
            ctx.textAlign = 'left';
            ctx.fillStyle = '#0f172a';
            ctx.font = `700 ${Math.round(8.4 * scale)}px "Segoe UI", Arial, sans-serif`;
            ctx.fillText(ex.title.slice(0, 38), m + 10 * scale, midY);

            ctx.textAlign = 'center';
            if (rec) {
                ctx.fillStyle = '#334155';
                ctx.fillText(`${rec.passedCount} / ${rec.totalCourses}`, m + 280 * scale, midY);
                ctx.fillText(st.ranksByExam[i] ? `${st.ranksByExam[i]}.` : '—', m + 380 * scale, midY);
                ctx.fillStyle = rec.avgScore >= 50 ? '#047857' : '#be123c';
                ctx.font = `800 ${Math.round(9 * scale)}px "Segoe UI", Arial, sans-serif`;
                ctx.fillText(String(rec.avgScore), m + 470 * scale, midY);
            } else {
                ctx.fillStyle = '#94a3b8';
                ctx.fillText('Katılmadı', m + 280 * scale, midY);
                ctx.fillText('—', m + 380 * scale, midY);
                ctx.fillText('—', m + 470 * scale, midY);
            }
            curY += rowH;
        });

        // Ders Bazlı Değişim (Sığdığı Kadar)
        const courseProg = buildStudentCourseProgression(st, activeExams).slice(0, 10);
        if (courseProg.length > 0 && curY < H - 120 * scale) {
            curY += 16 * scale;
            ctx.textAlign = 'left';
            ctx.fillStyle = '#0f172a';
            ctx.font = `800 ${Math.round(10 * scale)}px "Segoe UI", Arial, sans-serif`;
            ctx.fillText('DERS BAZLI PUAN SEYRİ', m, curY);
            curY += 12 * scale;

            const halfW = (contentW - 12 * scale) / 2;
            courseProg.forEach((cp, idx) => {
                const col = idx % 2;
                const row = Math.floor(idx / 2);
                const x = m + col * (halfW + 12 * scale);
                const y = curY + row * 19 * scale;
                if (y > H - 60 * scale) return;
                ctx.fillStyle = '#f8fafc';
                ctx.fillRect(x, y, halfW, 16 * scale);
                ctx.strokeStyle = '#e2e8f0';
                ctx.strokeRect(x, y, halfW, 16 * scale);

                ctx.textAlign = 'left';
                ctx.fillStyle = '#1e293b';
                ctx.font = `700 ${Math.round(7.6 * scale)}px "Segoe UI", Arial, sans-serif`;
                ctx.fillText(cp.courseName.slice(0, 22), x + 6 * scale, y + 8 * scale);

                ctx.textAlign = 'right';
                const hist = cp.entries.map(e => e.score).join('→');
                const deltaStr = cp.delta === null ? '' : (cp.delta > 0 ? ` (+${cp.delta})` : ` (${cp.delta})`);
                ctx.fillStyle = cp.delta > 0 ? '#047857' : (cp.delta < 0 ? '#be123c' : '#475569');
                ctx.fillText(`${hist}${deltaStr}`, x + halfW - 6 * scale, y + 8 * scale);
            });
        }

        // Alt bilgi
        ctx.strokeStyle = '#cbd5e1';
        ctx.beginPath();
        ctx.moveTo(m, H - 30 * scale);
        ctx.lineTo(W - m, H - 30 * scale);
        ctx.stroke();
        ctx.fillStyle = '#64748b';
        ctx.textAlign = 'left';
        ctx.font = `600 ${Math.round(7.6 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText('Selçuklu Dijital • Hasbî Dijital Araçlar • Resmî kurum belgesi değildir', m, H - 18 * scale);
        ctx.textAlign = 'right';
        ctx.fillText('Başarı, düzenli gayretin meyvesidir.', W - m, H - 18 * scale);

        const doc = new jsPDF({ orientation: 'p', unit: 'pt', format: [595, 842] });
        doc.addImage(cnv.toDataURL('image/png'), 'PNG', 0, 0, 595, 842, undefined, 'FAST');
        const blob = doc.output('blob');
        const outName = `${st.studentName} - Gelisim Karnesi.pdf`.replace(/[\\/:*?"<>|]/g, '');

        const waLines = [
            `📈 *${st.studentName} — AÖL Gelişim Takibi*`,
            ...activeExams.map((ex, i) => `• ${ex.title}: *${st.scoresByExam[i] !== null ? st.scoresByExam[i] + ' Puan' : 'Katılmadı'}*`),
            st.diffLast !== null ? `\nSon Değişim: *${st.diffLast > 0 ? '▲ +' + st.diffLast : (st.diffLast < 0 ? '▼ ' + st.diffLast : 'Sabit')} Puan*` : ''
        ].filter(Boolean).join('\n');

        if (bridge?.presentExportOutput) {
            bridge.presentExportOutput({
                title: `${st.studentName} — Gelişim Karnesi`,
                files: [{ name: outName, blob, mime: 'application/pdf' }],
                previewCanvas: cnv,
                whatsappText: waLines,
                toastMessage: 'Bireysel Gelişim Karnesi PDF olarak indirildi!'
            });
        } else {
            doc.save(outName);
        }
    }

    // =========================================================================
    // 6. SINIF GELİŞİM RAPORU (PDF & EXCEL)
    // =========================================================================

    function exportClassProgressPDF() {
        const model = computeComparisonModel();
        if (model.students.length === 0 || typeof window.jspdf === 'undefined') return;
        const { jsPDF } = window.jspdf;
        const scale = 2.4;
        const ptW = 595;
        const ptH = 842;
        const W = Math.round(ptW * scale);
        const H = Math.round(ptH * scale);
        const m = 28 * scale;
        const contentW = W - m * 2;
        const rows = getFilteredSortedStudents(model);
        const dormTitle = (model.examStats.find(e => e.dormitoryName)?.dormitoryName || '').trim();
        const examCols = model.examStats.slice(-5); // PDF'te en son 5 deneme sığar
        const examOffset = Math.max(0, model.examStats.length - examCols.length);

        const doc = new jsPDF({ orientation: 'p', unit: 'pt', format: [ptW, ptH] });
        let firstCanvas = null;

        const maxFirst = 19;
        const maxCont = 32;
        let offset = 0;
        let page = 1;

        while (offset < rows.length) {
            const chunk = rows.slice(offset, offset + (page === 1 ? maxFirst : maxCont));
            const cnv = document.createElement('canvas');
            cnv.width = W;
            cnv.height = H;
            const ctx = cnv.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, W, H);

            ctx.fillStyle = '#14304a';
            ctx.fillRect(m, 18 * scale, contentW, 4 * scale);

            ctx.fillStyle = '#9a7b3e';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'top';
            ctx.font = `bold ${Math.round(8 * scale)}px "Segoe UI", Arial, sans-serif`;
            ctx.fillText(dormTitle ? `${dormTitle} • AÇIK LİSE GELİŞİM ANALİZİ` : 'AÇIK LİSE GELİŞİM ANALİZİ', m, 28 * scale);

            ctx.fillStyle = '#0f2942';
            ctx.font = `800 ${Math.round(14.5 * scale)}px Georgia, serif`;
            ctx.fillText(`Sınıf Gelişim & Sınav Kıyaslama Raporu${page > 1 ? ' (Devam)' : ''}`, m, 40 * scale);

            let curY = 66 * scale;
            if (page === 1) {
                const chartCnv = document.createElement('canvas');
                drawTrendChartOnCanvas(chartCnv, model.examStats.map(e => e.title), model.examStats.map(e => Number(e.avg.toFixed(1))), {
                    width: 539,
                    height: 150,
                    scale,
                    accent: '#2563eb'
                });
                ctx.drawImage(chartCnv, m, curY, contentW, 150 * scale);
                ctx.strokeStyle = '#e2e8f0';
                ctx.strokeRect(m, curY, contentW, 150 * scale);
                curY += 164 * scale;
            }

            // Tablo Başlığı
            const thH = 24 * scale;
            ctx.fillStyle = '#14304a';
            ctx.fillRect(m, curY, contentW, thH);

            const colRankW = 26 * scale;
            const colNameW = 165 * scale;
            const colDiffW = 60 * scale;
            const colRankDiffW = 72 * scale;
            const examsAreaW = contentW - colRankW - colNameW - colDiffW - colRankDiffW;
            const exStep = examCols.length > 0 ? examsAreaW / examCols.length : 0;

            ctx.fillStyle = '#ffffff';
            ctx.textBaseline = 'middle';
            ctx.font = `bold ${Math.round(7.4 * scale)}px "Segoe UI", Arial, sans-serif`;
            ctx.textAlign = 'center';
            ctx.fillText('Sıra', m + colRankW / 2, curY + thH / 2);
            ctx.textAlign = 'left';
            ctx.fillText('Öğrenci Adı Soyadı', m + colRankW + 4 * scale, curY + thH / 2);
            ctx.textAlign = 'center';
            examCols.forEach((ex, i) => {
                const cx = m + colRankW + colNameW + exStep * (i + 0.5);
                ctx.fillText(ex.title.slice(0, 11), cx, curY + thH / 2);
            });
            ctx.fillText('Fark', m + colRankW + colNameW + examsAreaW + colDiffW / 2, curY + thH / 2);
            ctx.fillText('Sıra Değişim', m + colRankW + colNameW + examsAreaW + colDiffW + colRankDiffW / 2, curY + thH / 2);
            curY += thH;

            const rowH = 20 * scale;
            chunk.forEach((st, i) => {
                const gRank = offset + i + 1;
                ctx.fillStyle = i % 2 === 0 ? '#ffffff' : '#f8fafc';
                ctx.fillRect(m, curY, contentW, rowH);
                ctx.strokeStyle = '#e2e8f0';
                ctx.beginPath();
                ctx.moveTo(m, curY + rowH);
                ctx.lineTo(W - m, curY + rowH);
                ctx.stroke();

                const midY = curY + rowH / 2;
                ctx.textAlign = 'center';
                ctx.fillStyle = '#475569';
                ctx.font = `bold ${Math.round(7.8 * scale)}px "Segoe UI", Arial, sans-serif`;
                ctx.fillText(String(gRank), m + colRankW / 2, midY);

                ctx.textAlign = 'left';
                ctx.fillStyle = '#0f172a';
                ctx.fillText(st.studentName.slice(0, 25), m + colRankW + 4 * scale, midY);

                ctx.textAlign = 'center';
                examCols.forEach((_, i2) => {
                    const sc = st.scoresByExam[examOffset + i2];
                    const cx = m + colRankW + colNameW + exStep * (i2 + 0.5);
                    ctx.fillStyle = sc === null ? '#94a3b8' : (sc >= 50 ? '#047857' : '#dc2626');
                    ctx.fillText(sc === null ? '—' : String(sc), cx, midY);
                });

                const diffX = m + colRankW + colNameW + examsAreaW + colDiffW / 2;
                if (st.diffLast === null) {
                    ctx.fillStyle = '#94a3b8';
                    ctx.fillText('—', diffX, midY);
                } else {
                    ctx.fillStyle = st.diffLast > 0 ? '#047857' : (st.diffLast < 0 ? '#dc2626' : '#475569');
                    ctx.font = `800 ${Math.round(8 * scale)}px "Segoe UI", Arial, sans-serif`;
                    ctx.fillText(st.diffLast > 0 ? `+${st.diffLast}` : String(st.diffLast), diffX, midY);
                }

                const rdX = m + colRankW + colNameW + examsAreaW + colDiffW + colRankDiffW / 2;
                ctx.font = `600 ${Math.round(7.2 * scale)}px "Segoe UI", Arial, sans-serif`;
                if (st.rankDiff === null) {
                    ctx.fillStyle = '#94a3b8';
                    ctx.fillText(st.lastRank ? `${st.lastRank}.` : '—', rdX, midY);
                } else {
                    ctx.fillStyle = st.rankDiff > 0 ? '#047857' : (st.rankDiff < 0 ? '#dc2626' : '#475569');
                    ctx.fillText(`${st.prevRank}.→${st.lastRank}. (${st.rankDiff > 0 ? '+' : ''}${st.rankDiff})`, rdX, midY);
                }

                curY += rowH;
            });

            // Alt bilgi
            ctx.strokeStyle = '#cbd5e1';
            ctx.beginPath();
            ctx.moveTo(m, H - 26 * scale);
            ctx.lineTo(W - m, H - 26 * scale);
            ctx.stroke();
            ctx.fillStyle = '#64748b';
            ctx.textAlign = 'left';
            ctx.font = `600 ${Math.round(7.2 * scale)}px "Segoe UI", Arial, sans-serif`;
            ctx.fillText('Selçuklu Dijital • Hasbî Dijital Araçlar • Resmî kurum belgesi değildir', m, H - 15 * scale);
            ctx.textAlign = 'right';
            ctx.fillText(`Sayfa ${page}`, W - m, H - 15 * scale);

            if (!firstCanvas) firstCanvas = cnv;
            if (page > 1) doc.addPage([ptW, ptH], 'p');
            doc.addImage(cnv.toDataURL('image/png'), 'PNG', 0, 0, ptW, ptH, undefined, 'FAST');

            offset += chunk.length;
            page++;
        }

        const blob = doc.output('blob');
        const outName = `${dormTitle ? dormTitle + ' - ' : ''}Sinif Gelisim Raporu (${model.examStats.length} Sinav).pdf`.replace(/[\\/:*?"<>|]/g, '');
        const bridge = getBridge();
        if (bridge?.presentExportOutput) {
            bridge.presentExportOutput({
                title: `Sınıf Gelişim Raporu (${rows.length} Öğrenci)`,
                files: [{ name: outName, blob, mime: 'application/pdf' }],
                previewCanvas: firstCanvas,
                toastMessage: 'Sınıf Gelişim Raporu PDF olarak indirildi!'
            });
        } else {
            doc.save(outName);
        }
    }

    function exportClassProgressExcel() {
        if (typeof XLSX === 'undefined') {
            showToast('Excel kütüphanesi yüklenemedi.', 'error');
            return;
        }
        const model = computeComparisonModel();
        if (model.students.length === 0) return;
        const rows = getFilteredSortedStudents(model);
        const dormTitle = (model.examStats.find(e => e.dormitoryName)?.dormitoryName || '').trim();

        const wb = XLSX.utils.book_new();
        const header = ['Sıra', 'Öğrenci Adı Soyadı', ...model.examStats.map(e => e.title), 'Son Puan Farkı', 'Sıra Farkı', 'Durum'];
        const aoa = [header];
        rows.forEach((st, i) => {
            aoa.push([
                i + 1,
                st.studentName,
                ...st.scoresByExam.map(sc => sc === null ? '-' : sc),
                st.diffLast === null ? '-' : st.diffLast,
                st.rankDiff === null ? '-' : st.rankDiff,
                st.crossedPass ? 'Barajı Yeni Aştı' : (st.diffLast > 0 ? 'Yükselişte' : (st.diffLast < 0 ? 'Düşüşte' : (st.diffLast === 0 ? 'Sabit' : 'Tek Sınav')))
            ]);
        });
        const ws1 = XLSX.utils.aoa_to_sheet(aoa);
        ws1['!cols'] = [{ wch: 7 }, { wch: 26 }, ...model.examStats.map(() => ({ wch: 16 })), { wch: 14 }, { wch: 12 }, { wch: 18 }];
        XLSX.utils.book_append_sheet(wb, ws1, 'Gelisim_Kiyaslama');

        const aoa2 = [['Deneme Adı', 'Tarih', 'Katılımcı', 'Sınıf Ortalaması', '50+ Başarı Oranı (%)']];
        model.examStats.forEach(e => {
            aoa2.push([e.title, e.dateStr, e.count, Number(e.avg.toFixed(1)), Number(e.passRate.toFixed(1))]);
        });
        const ws2 = XLSX.utils.aoa_to_sheet(aoa2);
        ws2['!cols'] = [{ wch: 28 }, { wch: 14 }, { wch: 12 }, { wch: 18 }, { wch: 20 }];
        XLSX.utils.book_append_sheet(wb, ws2, 'Sinav_Ozetleri');

        const outBuf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
        const blob = new Blob([outBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        const outName = `${dormTitle ? dormTitle + ' - ' : ''}Sinif Gelisim Kiyaslama.xlsx`.replace(/[\\/:*?"<>|]/g, '');

        const bridge = getBridge();
        if (bridge?.presentExportOutput) {
            bridge.presentExportOutput({
                title: `Sınıf Gelişim Excel Raporu (${rows.length} Öğrenci)`,
                files: [{ name: outName, blob, mime: blob.type }],
                toastMessage: 'Sınıf Gelişim Excel Raporu indirildi!'
            });
        } else {
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = outName;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 4000);
        }
    }

    // =========================================================================
    // 7. BAŞLATMA & OLAY BAĞLANTILARI
    // =========================================================================

    function cacheElements() {
        const g = id => document.getElementById(id);
        pEls.section = g('progress-section');
        pEls.fileInput = g('progress-file-input');
        pEls.dropzone = g('progress-dropzone');
        pEls.emptyBox = g('progress-empty-state');
        pEls.dashboard = g('progress-dashboard');
        pEls.liveCaptureBar = g('progress-live-capture-bar');
        pEls.liveCaptureLabel = g('progress-live-capture-label');
        pEls.examStrip = g('progress-exam-strip');
        pEls.needSecondHint = g('progress-need-second-hint');

        pEls.kpiAvgVal = g('prog-kpi-avg-val');
        pEls.kpiAvgSub = g('prog-kpi-avg-sub');
        pEls.kpiUpVal = g('prog-kpi-up-val');
        pEls.kpiUpSub = g('prog-kpi-up-sub');
        pEls.kpiStarVal = g('prog-kpi-star-val');
        pEls.kpiStarSub = g('prog-kpi-star-sub');
        pEls.kpiCrossVal = g('prog-kpi-cross-val');
        pEls.kpiCrossSub = g('prog-kpi-cross-sub');

        pEls.trendCanvas = g('progress-trend-canvas');
        pEls.searchInput = g('progress-search-input');
        pEls.sortSelect = g('progress-sort-select');
        pEls.thead = g('progress-table-thead');
        pEls.tbody = g('progress-table-tbody');

        pEls.studentModal = g('progress-student-modal');
        pEls.stModalName = g('prog-st-modal-name');
        pEls.stModalMeta = g('prog-st-modal-meta');
        pEls.stModalCanvas = g('prog-st-modal-canvas');
        pEls.stModalCourses = g('prog-st-modal-courses');
        pEls.stModalComment = g('prog-st-modal-comment');
    }

    function bindEvents() {
        document.getElementById('btn-omr-save-archive')?.addEventListener('click', saveCurrentOMRToArchive);
        document.getElementById('btn-prog-save-live')?.addEventListener('click', saveCurrentOMRToArchive);
        document.getElementById('btn-prog-add-files')?.addEventListener('click', () => pEls.fileInput?.click());
        document.getElementById('btn-prog-add-files-empty')?.addEventListener('click', () => pEls.fileInput?.click());
        document.getElementById('btn-prog-backup')?.addEventListener('click', backupFullArchive);
        document.getElementById('btn-prog-clear-all')?.addEventListener('click', () => {
            if (pState.exams.length === 0) return;
            if (!window.confirm('Tüm kayıtlı sınav kıyaslama arşivi temizlensin mi?')) return;
            pState.exams = [];
            saveArchive();
            renderAll();
            showToast('Sınav arşivi temizlendi.', 'info');
        });

        document.getElementById('btn-prog-export-pdf')?.addEventListener('click', exportClassProgressPDF);
        document.getElementById('btn-prog-export-xlsx')?.addEventListener('click', exportClassProgressExcel);

        pEls.fileInput?.addEventListener('change', (e) => {
            if (e.target.files?.length) importExamFilesToArchive(e.target.files);
            e.target.value = '';
        });

        // Drag & drop (hem boş ekranda hem dashboard'da)
        [pEls.dropzone, pEls.section].filter(Boolean).forEach(zone => {
            zone.addEventListener('dragover', (e) => {
                if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
            });
            zone.addEventListener('drop', (e) => {
                const files = Array.from(e.dataTransfer?.files || []).filter(f => /\.(txt|json)$/i.test(f.name) || f.type === 'text/plain' || f.type === 'application/json');
                if (files.length > 0) {
                    e.preventDefault();
                    importExamFilesToArchive(files);
                }
            });
        });

        // Zaman çizelgesi işlemleri (toggle, taşı, adlandır, sil)
        pEls.examStrip?.addEventListener('click', (e) => {
            const moveBtn = e.target.closest('[data-prog-move]');
            if (moveBtn) {
                const id = moveBtn.getAttribute('data-prog-move');
                const dir = parseInt(moveBtn.getAttribute('data-dir'), 10);
                const idx = pState.exams.findIndex(ex => ex.id === id);
                const target = idx + dir;
                if (idx >= 0 && target >= 0 && target < pState.exams.length) {
                    const tmp = pState.exams[idx];
                    pState.exams[idx] = pState.exams[target];
                    pState.exams[target] = tmp;
                    saveArchive();
                    renderAll();
                }
                return;
            }
            const renBtn = e.target.closest('[data-prog-rename]');
            if (renBtn) {
                const id = renBtn.getAttribute('data-prog-rename');
                const ex = pState.exams.find(x => x.id === id);
                if (!ex) return;
                const next = window.prompt('Yeni sınav adını yazın:', ex.title);
                if (next && next.trim()) {
                    ex.title = next.trim();
                    saveArchive();
                    renderAll();
                }
                return;
            }
            const delBtn = e.target.closest('[data-prog-del]');
            if (delBtn) {
                const id = delBtn.getAttribute('data-prog-del');
                const ex = pState.exams.find(x => x.id === id);
                if (!ex) return;
                if (!window.confirm(`"${ex.title}" arşivden silinsin mi?`)) return;
                pState.exams = pState.exams.filter(x => x.id !== id);
                saveArchive();
                renderAll();
            }
        });
        pEls.examStrip?.addEventListener('change', (e) => {
            const chk = e.target.closest('[data-prog-toggle]');
            if (!chk) return;
            const id = chk.getAttribute('data-prog-toggle');
            const ex = pState.exams.find(x => x.id === id);
            if (ex) {
                ex.enabled = chk.checked;
                saveArchive();
                renderAll();
            }
        });

        // Arama, filtre, sıralama
        pEls.searchInput?.addEventListener('input', (e) => {
            pState.search = e.target.value || '';
            renderComparisonTable(computeComparisonModel());
        });
        pEls.sortSelect?.addEventListener('change', (e) => {
            pState.sortBy = e.target.value || 'latest';
            renderComparisonTable(computeComparisonModel());
        });
        document.querySelectorAll('[data-prog-filter]').forEach(btn => {
            btn.addEventListener('click', () => {
                pState.filter = btn.getAttribute('data-prog-filter') || 'all';
                renderComparisonTable(computeComparisonModel());
            });
        });

        // Bireysel öğrenci modalı
        pEls.tbody?.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-prog-student]');
            if (btn) openStudentModal(btn.getAttribute('data-prog-student'));
        });
        document.getElementById('prog-st-modal-close')?.addEventListener('click', () => pEls.studentModal?.classList.add('hidden'));
        document.getElementById('prog-st-modal-ok')?.addEventListener('click', () => pEls.studentModal?.classList.add('hidden'));
        document.getElementById('prog-st-modal-pdf')?.addEventListener('click', exportStudentProgressPDF);
        document.getElementById('prog-st-modal-wa')?.addEventListener('click', () => {
            const ctxData = pState.activeModalStudent;
            if (!ctxData) return;
            const { student: st, activeExams } = ctxData;
            const txt = [
                `📈 *${st.studentName} — Açık Lise Gelişim Takibi*`,
                ...activeExams.map((ex, i) => `• ${ex.title}: *${st.scoresByExam[i] !== null ? st.scoresByExam[i] + ' Puan' : 'Katılmadı'}*`),
                st.diffLast !== null ? `\nSon Değişim: *${st.diffLast > 0 ? '▲ +' + st.diffLast : (st.diffLast < 0 ? '▼ ' + st.diffLast : 'Sabit')} Puan*` : ''
            ].filter(Boolean).join('\n');
            window.open(`https://api.whatsapp.com/send?text=${encodeURIComponent(txt)}`, '_blank', 'noopener');
        });
        pEls.studentModal?.addEventListener('click', (e) => {
            if (e.target === pEls.studentModal) pEls.studentModal.classList.add('hidden');
        });
        window.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') pEls.studentModal?.classList.add('hidden');
        });
    }

    function init() {
        if (pState.initialized) return;
        pState.initialized = true;
        pState.exams = loadArchive();
        cacheElements();
        bindEvents();
        updateArchiveBadge();
    }

    function onTabActivated() {
        if (!pState.initialized) init();
        renderAll();
    }

    window.AOLProgress = {
        init,
        onTabActivated,
        saveCurrentOMRToArchive
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
