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

    function splitExamTitleAndDate(ex) {
        const rawTitle = String(ex?.title || '').trim();
        const fallbackDate = String(ex?.dateStr || '').trim();
        // Parantez içinde tarih varsa ayır: "2. Deneme (08.12.2026)" -> name: "2. Deneme", date: "08.12.2026"
        const m = rawTitle.match(/^(.*?)\s*\((\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\)\s*$/);
        if (m) {
            return {
                name: (m[1] || rawTitle).trim(),
                date: m[2].trim()
            };
        }
        // Başlığın kendisinde tarih geçiyorsa ayır
        const m2 = rawTitle.match(/(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})/);
        if (m2) {
            const cleaned = rawTitle.replace(m2[0], '').replace(/[()•\-–—]+$/g, '').replace(/^[\s•\-–—]+/, '').trim();
            return {
                name: cleaned || rawTitle,
                date: m2[1].trim()
            };
        }
        return {
            name: rawTitle || 'Deneme',
            date: fallbackDate
        };
    }

    function computeExamTiersMap(sortedRecords) {
        const tierMap = new Map();
        const bridge = getBridge();
        if (bridge && typeof bridge.getCreditTiers === 'function') {
            const tiers = bridge.getCreditTiers(sortedRecords);
            for (const t of tiers) {
                const list = t.records || [];
                list.forEach((rec, idx) => {
                    tierMap.set(rec.key, {
                        isStars: !!t.isStars,
                        tierLabel: t.label || '',
                        tierShortName: t.shortName || t.label || '',
                        creditRange: t.creditRange || '',
                        badgeIcon: t.badgeIcon || (t.isStars ? '⭐' : '🏆'),
                        motto: t.motto || '',
                        tierFullTitle: t.fullTitle || t.label || '',
                        rank: idx + 1,
                        total: list.length
                    });
                });
            }
            return tierMap;
        }
        // Köprü yoksa yedek Yıldızlar kontrolü
        sortedRecords.forEach((rec, idx) => {
            const isStars = (rec.totalCourses || 0) > 0 && (rec.passedCount || 0) === (rec.totalCourses || 0);
            tierMap.set(rec.key, {
                isStars,
                tierLabel: isStars ? 'Yıldızlar Kulvarı' : 'Gayret Kulvarı',
                tierShortName: isStars ? 'Yıldızlar' : 'Gayret',
                creditRange: isStars ? 'Tüm Dersler • %100' : 'Genel',
                badgeIcon: isStars ? '⭐' : '🧭',
                motto: '',
                tierFullTitle: isStars ? '⭐ Yıldızlar Kulvarı (%100)' : 'Gayret Kulvarı',
                rank: idx + 1,
                total: sortedRecords.length
            });
        });
        return tierMap;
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
                .map(x => {
                    const item = {
                        courseName: String(x.courseName).trim(),
                        correct: Number(x.correct) || 0,
                        wrong: Number(x.wrong) || 0,
                        empty: Number(x.empty) || 0,
                        score: Number(x.score) || 0
                    };
                    if (typeof x.ans === 'string' && x.ans.trim()) {
                        item.ans = x.ans.trim();
                    } else if (Array.isArray(x.details) && x.details.length > 0) {
                        item.ans = x.details.map(d => {
                            const st = d.status === 'correct' ? 'c' : (d.status === 'wrong' ? 'w' : (d.status === 'invalid' ? 'i' : 'e'));
                            return `${d.marked || '-'}/${d.trueAns || '-'}/${st}`;
                        }).join(',');
                    }
                    return item;
                });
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
        // Kayıtlardaki en sık geçen geçerli optik sınav tarihini esas al
        const dateCounts = new Map();
        for (const r of recs) {
            const ds = String(r?.dateStr || '').trim();
            if (/^\d{1,2}\.\d{1,2}\.\d{4}$/.test(ds)) {
                dateCounts.set(ds, (dateCounts.get(ds) || 0) + 1);
            }
        }
        let dateStr = '';
        let maxCnt = 0;
        for (const [ds, cnt] of dateCounts.entries()) {
            if (cnt > maxCnt) { maxCnt = cnt; dateStr = ds; }
        }
        if (!dateStr) {
            dateStr = recs[0]?.dateStr || new Date().toLocaleDateString('tr-TR', { day: '2-digit', month: '2-digit', year: 'numeric' });
        }
        const defaultTitle = `${pState.exams.length + 1}. Deneme (${dateStr})`;
        const title = window.prompt('Bu sınavı gelişim kıyaslama arşivine hangi adla kaydedelim?', defaultTitle);
        if (title === null) return;
        const cleanTitle = title.trim() || defaultTitle;
        const parsedTitleDate = splitExamTitleAndDate({ title: cleanTitle, dateStr }).date || dateStr;
        const dormTitle = (recs.find(r => r.dormitoryName)?.dormitoryName || bridge?.state?.dormitoryName || '').trim().toLocaleUpperCase('tr-TR');

        const cleanRecords = sanitizeRecordList(recs, dormTitle, parsedTitleDate);
        pState.exams.push({
            id: `ex_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            title: cleanTitle,
            dateStr: parsedTitleDate,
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

    function buildExamFingerprint(dateStr, records) {
        const list = records || [];
        const scoreSum = list.reduce((s, r) => s + (Number(r.avgScore) || 0), 0);
        const courseSum = list.reduce((s, r) => s + (Number(r.totalCourses) || 0), 0);
        const keys = list.map(r => r.key).sort();
        const edge = keys.length > 0 ? `${keys[0]}|${keys[keys.length - 1]}` : '';
        return `${String(dateStr || '').trim()}|${list.length}|${scoreSum}|${courseSum}|${edge}`;
    }

    async function importExamFilesToArchive(fileList) {
        const files = Array.from(fileList || []).filter(f => /\.(txt|json)$/i.test(f.name) || f.type === 'text/plain' || f.type === 'application/json');
        if (files.length === 0) {
            showToast('Lütfen geçerli .txt veya .json sınav sonuç dosyaları seçin.', 'warning');
            return;
        }

        // Doğal sıralama (Deneme 1, Deneme 2, ...)
        files.sort((a, b) => a.name.localeCompare(b.name, 'tr', { numeric: true }));

        const existingFps = new Set(pState.exams.map(ex => buildExamFingerprint(ex.dateStr, ex.records)));
        let addedExams = 0;
        let skippedDupes = 0;
        let failedFiles = 0;

        for (const file of files) {
            try {
                const parsed = JSON.parse(await file.text());

                // 1) Çoklu sınav arşivi yedeği ise tüm sınavları ekle
                if (parsed && parsed.format === 'selcuklu-omr-archive-v1' && Array.isArray(parsed.exams)) {
                    for (const ex of parsed.exams) {
                        const cleanRecs = sanitizeRecordList(ex.records, ex.dormitoryName, ex.dateStr);
                        if (cleanRecs.length === 0) continue;
                        const fp = buildExamFingerprint(ex.dateStr, cleanRecs);
                        if (existingFps.has(fp)) {
                            skippedDupes++;
                            continue;
                        }
                        existingFps.add(fp);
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
                const fp = buildExamFingerprint(dateStr, cleanRecs);
                if (existingFps.has(fp)) {
                    skippedDupes++;
                    continue;
                }
                existingFps.add(fp);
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
            if (skippedDupes > 0) {
                showToast(`Bu ${skippedDupes} sınav arşivde zaten mevcut (mükerrer ekleme engellendi).`, 'info');
            } else {
                showToast('Seçilen dosyalarda geçerli sınav sonuç kaydı bulunamadı.', 'error');
            }
            return;
        }

        saveArchive();
        renderAll();
        const extra = [
            skippedDupes > 0 ? `${skippedDupes} mükerrer atlandı` : '',
            failedFiles > 0 ? `${failedFiles} geçersiz dosya atlandı` : ''
        ].filter(Boolean).join(', ');
        showToast(`${addedExams} deneme sınavı kıyaslama arşivine eklendi!${extra ? ` (${extra})` : ''}`, 'success');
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
            const tierByKey = computeExamTiersMap(sorted);

            const avg = sorted.length > 0
                ? sorted.reduce((s, r) => s + r.avgScore, 0) / sorted.length
                : 0;
            const passRate = sorted.length > 0
                ? (sorted.filter(r => r.avgScore >= 50).length / sorted.length) * 100
                : 0;

            const parts = splitExamTitleAndDate(ex);
            examStats.push({
                id: ex.id,
                title: ex.title,
                shortName: parts.name,
                fullDate: parts.date,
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
                        tiersByExam: new Array(activeExams.length).fill(null),
                        recordsByExam: new Array(activeExams.length).fill(null)
                    });
                }
                const st = studentMap.get(rec.key);
                st.studentName = rec.studentName; // en güncel yazımı koru
                if (rec.dormitoryName) st.dormitoryName = rec.dormitoryName;
                st.scoresByExam[exIdx] = rec.avgScore;
                st.ranksByExam[exIdx] = rankByKey.get(rec.key) || null;
                st.tiersByExam[exIdx] = tierByKey.get(rec.key) || null;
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

            const lastRec = lastIdx !== undefined ? st.recordsByExam[lastIdx] : null;
            const prevRec = prevIdx !== null ? st.recordsByExam[prevIdx] : null;
            const lastTier = lastIdx !== undefined ? st.tiersByExam[lastIdx] : null;
            const prevTier = prevIdx !== null ? st.tiersByExam[prevIdx] : null;

            // Fark: en az 2 sınava girdiyse son sınav - bir önceki sınav (genel başlangıç-son farkı da saklanır)
            const diffLast = prevScore !== null ? (lastScore - prevScore) : null;
            const diffOverall = attendedIdx.length >= 2 ? (lastScore - firstScore) : null;

            const lastRank = lastIdx !== undefined ? st.ranksByExam[lastIdx] : null;
            const prevRank = prevIdx !== null ? st.ranksByExam[prevIdx] : null;
            const rankDiff = (prevRank !== null && lastRank !== null) ? (prevRank - lastRank) : null;

            const crossedPass = (prevScore !== null && prevScore < 50 && lastScore >= 50);

            students.push({
                ...st,
                attendedCount: attendedIdx.length,
                attendedIdx,
                firstScore,
                prevScore,
                lastScore,
                lastRec,
                prevRec,
                lastTier,
                prevTier,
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
        const padB = 42;
        const plotW = Math.max(40, W - padL - padR);
        const plotH = Math.max(40, H - padT - padB);
        const xInset = values && values.length >= 2 ? Math.min(46, plotW * 0.12) : 0;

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

        // 50 baraj etiketi (sağdaki nokta 50 civarındaysa çakışmayı önlemek için güvenli tarafa yerleştir)
        const passY = padT + plotH * 0.5;
        const lastValidVal = Array.isArray(values) ? [...values].reverse().find(v => v !== null && v !== undefined) : null;
        const firstValidVal = Array.isArray(values) ? values.find(v => v !== null && v !== undefined) : null;
        const rightNear50 = lastValidVal !== null && lastValidVal >= 42 && lastValidVal <= 66;
        const leftNear50 = firstValidVal !== null && firstValidVal >= 42 && firstValidVal <= 66;
        ctx.fillStyle = '#b45309';
        ctx.font = 'bold 8.8px "Segoe UI", Arial, sans-serif';
        if (!rightNear50) {
            ctx.textAlign = 'right';
            ctx.textBaseline = 'bottom';
            ctx.fillText('Geçme Barajı (50)', W - padR, passY - 4);
        } else if (!leftNear50) {
            ctx.textAlign = 'left';
            ctx.textBaseline = 'bottom';
            ctx.fillText('Geçme Barajı (50)', padL + 6, passY - 4);
        } else {
            ctx.textAlign = 'center';
            ctx.textBaseline = 'top';
            ctx.fillText('Geçme Barajı (50)', padL + plotW / 2, passY + 5);
        }

        if (!values || values.length === 0) return;

        const pts = values.map((v, i) => {
            const x = values.length === 1
                ? padL + plotW / 2
                : padL + xInset + (i / (values.length - 1)) * Math.max(20, plotW - xInset * 2);
            const y = v === null ? null : (padT + plotH - (Math.max(0, Math.min(100, v)) / 100) * plotH);
            const rawLbl = labels[i];
            const labelObj = (rawLbl && typeof rawLbl === 'object')
                ? rawLbl
                : splitExamTitleAndDate({ title: rawLbl || `${i + 1}. Sınav`, dateStr: '' });
            return { x, y, v, name: labelObj.name, date: labelObj.date };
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

        // Noktalar + Değer Etiketleri + 2 Satırlı X Ekseni (Deneme Adı + Tam Tarih)
        pts.forEach((p) => {
            ctx.textAlign = 'center';
            ctx.textBaseline = 'top';
            ctx.fillStyle = '#334155';
            ctx.font = '700 9.5px "Segoe UI", Arial, sans-serif';
            const line1 = p.name.length > 18 ? p.name.slice(0, 17) + '…' : p.name;
            ctx.fillText(line1, p.x, padT + plotH + 8);

            if (p.date) {
                ctx.fillStyle = '#64748b';
                ctx.font = '600 8.5px "Segoe UI", Arial, sans-serif';
                ctx.fillText(p.date, p.x, padT + plotH + 21);
            }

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
                model.examStats.map(e => ({ name: e.shortName, date: e.fullDate })),
                model.examStats.map(e => Number(e.avg.toFixed(1))),
                { height: 215, accent: '#2563eb' }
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
                        <button type="button" data-prog-open-omr="${ex.id}" title="Bu sınavı Optik Okuyucu'da aç (tekil karneleri ve Excel çıktısını yeniden al)" class="px-2 h-6 rounded-md bg-emerald-50 hover:bg-emerald-600 text-emerald-700 hover:text-white border border-emerald-200 text-[10.5px] font-bold transition mr-0.5">Optik'te Aç</button>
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
                <th class="py-2 px-2 text-center font-bold w-10">#</th>
                <th class="py-2 px-2.5 font-bold text-left">Öğrenci Adı Soyadı</th>
                ${examCols.map((ex) => `
                    <th class="py-1.5 px-1.5 text-center font-bold leading-tight whitespace-nowrap" title="${esc(ex.title)}">
                        <div class="text-[11px] font-extrabold text-slate-700">${esc(ex.shortName)}</div>
                        ${ex.fullDate ? `<div class="text-[9.5px] font-semibold text-slate-400 mt-0.5">${esc(ex.fullDate)}</div>` : ''}
                    </th>`).join('')}
                <th class="py-2 px-2 text-center font-bold whitespace-nowrap">Puan Farkı</th>
                <th class="py-2 px-2 text-center font-bold whitespace-nowrap">Geçilen Ders</th>
                <th class="py-2 px-2.5 text-right font-bold whitespace-nowrap">Gelişim</th>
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

            let passedHtml = `<span class="text-[11px] text-slate-400">—</span>`;
            if (st.lastRec) {
                const isAll = st.lastRec.totalCourses > 0 && st.lastRec.passedCount === st.lastRec.totalCourses;
                if (st.prevRec) {
                    const pDelta = st.lastRec.passedCount - st.prevRec.passedCount;
                    const cls = isAll ? 'text-amber-700 font-extrabold' : (pDelta > 0 ? 'text-emerald-700 font-bold' : (pDelta < 0 ? 'text-rose-600 font-bold' : 'text-slate-600 font-semibold'));
                    passedHtml = `<span class="text-[11px] ${cls}">${st.prevRec.passedCount}/${st.prevRec.totalCourses} → ${st.lastRec.passedCount}/${st.lastRec.totalCourses}${isAll ? ' ★' : ''}</span>`;
                } else {
                    passedHtml = `<span class="text-[11px] ${isAll ? 'text-amber-700 font-extrabold' : 'text-slate-600 font-semibold'}">${st.lastRec.passedCount}/${st.lastRec.totalCourses}${isAll ? ' ★' : ''}</span>`;
                }
            }

            const scoreCells = st.scoresByExam.map(sc => {
                if (sc === null) return `<td class="py-2 px-1.5 text-center text-slate-300">—</td>`;
                const cls = sc >= 50 ? 'text-emerald-700 font-extrabold' : 'text-rose-600 font-extrabold';
                return `<td class="py-2 px-1.5 text-center ${cls}">${sc}</td>`;
            }).join('');

            // Kulvar & derece rozeti (her kulvarın kendi sembolü + 50+ barajı aşan ilk 3'e madalya vurgusu)
            let kulvarPill = '';
            if (st.lastTier) {
                const t = st.lastTier;
                const icon = t.badgeIcon || (t.isStars ? '⭐' : '🏆');
                const sName = t.tierShortName || t.tierLabel || 'Kulvar';
                const hasBaraj = (st.lastScore || 0) >= 50;
                const tip = t.creditRange ? `${t.tierLabel} (${t.creditRange}) • ${t.rank}./${t.total}${!t.isStars && t.rank <= 3 && !hasBaraj ? ' — Madalya için 50+ baraj gerekir' : ''}` : t.tierLabel;
                if (t.isStars) {
                    kulvarPill = `<span class="ml-1 inline-flex items-center text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 border border-amber-300/80" title="${esc(tip)}">⭐ Yıldızlar</span>`;
                } else if (hasBaraj && t.rank === 1 && t.total >= 2) {
                    kulvarPill = `<span class="ml-1 inline-flex items-center text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-300" title="${esc(tip)}">🥇 ${icon} ${esc(sName)} 1.</span>`;
                } else if (hasBaraj && t.rank === 2 && t.total >= 3) {
                    kulvarPill = `<span class="ml-1 inline-flex items-center text-[10px] font-bold px-1.5 py-0.5 rounded bg-sky-50 text-sky-800 border border-sky-200" title="${esc(tip)}">🥈 ${icon} ${esc(sName)} 2.</span>`;
                } else if (hasBaraj && t.rank === 3 && t.total >= 3) {
                    kulvarPill = `<span class="ml-1 inline-flex items-center text-[10px] font-bold px-1.5 py-0.5 rounded bg-orange-50 text-orange-800 border border-orange-200" title="${esc(tip)}">🥉 ${icon} ${esc(sName)} 3.</span>`;
                } else if (!hasBaraj && t.rank <= 3 && t.total >= 2) {
                    kulvarPill = `<span class="ml-1 inline-flex items-center text-[9.5px] font-bold px-1.5 py-0.5 rounded bg-amber-50/70 text-amber-800 border border-amber-200/80" title="${esc(tip)}">🎯 ${icon} ${esc(sName)} ${t.rank}. (50+)</span>`;
                } else {
                    kulvarPill = `<span class="ml-1 inline-flex items-center text-[9.5px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200/80" title="${esc(tip)}">${icon} ${esc(sName)}</span>`;
                }
            }

            const crossPill = st.crossedPass
                ? `<span class="ml-1 inline-flex items-center text-[9.5px] font-bold px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200" title="Genel ortalamasını 50 geçme barajının üzerine çıkardı (${st.prevScore} → ${st.lastScore})">🎯 50+ Aştı</span>`
                : '';

            return `
                <tr class="hover:bg-rose-50/40 transition border-b border-slate-100">
                    <td class="py-2 px-2 text-center text-xs font-bold text-slate-500">${idx + 1}</td>
                    <td class="py-2 px-2.5 text-xs font-bold text-slate-800">
                        <button type="button" data-prog-student="${esc(st.key)}" class="hover:text-rose-700 hover:underline text-left">${esc(st.studentName)}</button>
                        ${kulvarPill}${crossPill}
                    </td>
                    ${scoreCells}
                    <td class="py-2 px-2 text-center">${diffHtml}</td>
                    <td class="py-2 px-2 text-center whitespace-nowrap">${passedHtml}</td>
                    <td class="py-2 px-2.5 text-right whitespace-nowrap">
                        <button type="button" data-prog-student="${esc(st.key)}" class="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-600 text-rose-700 hover:text-white border border-rose-200 text-[11px] font-bold transition">İncele / PDF</button>
                    </td>
                </tr>`;
        }).join('');
    }

    // =========================================================================
    // 5. BİREYSEL GELİŞİM KARNESİ MODALI, MOTİVASYON MOTORU & PDF ÇIKTISI
    // =========================================================================

    function buildStudentCourseProgression(student, activeExams) {
        const map = new Map();
        activeExams.forEach((ex, exIdx) => {
            const rec = student.recordsByExam[exIdx];
            if (!rec) return;
            const seenInExam = new Map();
            for (const c of (rec.results || [])) {
                const baseKey = normalizeCourseKey(c.courseName);
                const occ = (seenInExam.get(baseKey) || 0) + 1;
                seenInExam.set(baseKey, occ);
                const ck = occ === 1 ? baseKey : `${baseKey}#${occ}`;
                const displayName = occ === 1 ? c.courseName : `${c.courseName} (${occ})`;
                if (!map.has(ck)) {
                    map.set(ck, { courseName: displayName, entries: [] });
                }
                map.get(ck).entries.push({ examIdx: exIdx, examTitle: ex.title, score: c.score });
            }
        });
        return Array.from(map.values()).map(item => {
            const first = item.entries[0];
            const last = item.entries[item.entries.length - 1];
            const prev = item.entries.length >= 2 ? item.entries[item.entries.length - 2] : null;
            const delta = prev !== null ? (last.score - prev.score) : null;
            return { ...item, firstScore: first.score, prevScore: prev ? prev.score : null, lastScore: last.score, delta };
        }).sort((a, b) => (b.entries.length - a.entries.length) || ((b.delta ?? -999) - (a.delta ?? -999)) || (b.lastScore - a.lastScore));
    }

    function formatTierShort(tier, score = 50) {
        if (!tier) return '—';
        if (tier.isStars) return '⭐ Yıldızlar (%100)';
        const icon = tier.badgeIcon ? `${tier.badgeIcon} ` : '';
        const name = tier.tierLabel || tier.tierShortName || 'Kulvar';
        const hasBaraj = Number(score) >= 50;
        const medal = hasBaraj ? (tier.rank === 1 ? '🥇 ' : (tier.rank === 2 ? '🥈 ' : (tier.rank === 3 ? '🥉 ' : ''))) : '';
        return `${medal}${icon}${name} (${tier.rank}./${tier.total})`;
    }

    function buildStudentMotivation(st, activeExams, courseProg) {
        const firstName = (st.studentName || 'Öğrencimiz').trim().split(/\s+/)[0];
        const attended = st.attendedIdx || [];
        const lastIdx = attended[attended.length - 1];
        const prevIdx = attended.length >= 2 ? attended[attended.length - 2] : null;
        const lastTier = lastIdx !== undefined ? st.tiersByExam?.[lastIdx] : null;
        const prevTier = prevIdx !== null ? st.tiersByExam?.[prevIdx] : null;

        // Geçmiş denemelerdeki en parlak kulvar/Yıldızlar başarısını bul (son sınav hariç)
        let pastStarExam = null;
        let pastTopRankExam = null;
        for (const i of attended) {
            if (i === lastIdx) continue;
            const t = st.tiersByExam?.[i];
            if (!t) continue;
            const exName = splitExamTitleAndDate(activeExams[i]).name;
            if (t.isStars && !pastStarExam) {
                pastStarExam = { examName: exName, tier: t, score: st.scoresByExam[i] };
            } else if (!t.isStars && t.rank <= 3 && t.total >= 3 && (st.scoresByExam[i] || 0) >= 50 && (!pastTopRankExam || t.rank < pastTopRankExam.tier.rank)) {
                pastTopRankExam = { examName: exName, tier: t, score: st.scoresByExam[i] };
            }
        }

        // Üst üste Yıldızlar serisi
        let starStreak = 0;
        for (let k = attended.length - 1; k >= 0; k--) {
            if (st.tiersByExam?.[attended[k]]?.isStars) starStreak++;
            else break;
        }

        // Kendi rekorunu kırıp kırmadığı
        const pastScores = attended.filter(i => i !== lastIdx).map(i => st.scoresByExam[i]).filter(s => s !== null);
        const maxPast = pastScores.length > 0 ? Math.max(...pastScores) : null;
        const isPersonalBest = maxPast !== null && st.lastScore > maxPast;

        // En çok yükselen ders
        const topCourse = [...(courseProg || [])]
            .filter(cp => cp.delta !== null && cp.delta >= 20)
            .sort((a, b) => b.delta - a.delta)[0] || null;

        let headline = '';
        let body = '';
        let tone = 'blue'; // 'gold' | 'emerald' | 'blue' | 'amber'

        const hasBaraj = (st.lastScore || 0) >= 50;
        const missingBarajPts = Math.max(1, Math.round(50 - (st.lastScore || 0)));

        if (st.diffLast === null) {
            if (lastTier?.isStars) {
                tone = 'gold';
                headline = `★ Yıldızlar Onur Listesi'yle Güçlü Başlangıç!`;
                body = `Tebrikler ${firstName}! Katıldığın bu denemede tüm derslerini geçerek (${st.lastScore} puan) ⭐ Yıldızlar Onur Listesi'ne girdin. Bu harika tempoyu bir sonraki denemede de koruyalım!`;
            } else if (lastTier && lastTier.rank <= 3 && lastTier.total >= 3 && hasBaraj) {
                tone = 'emerald';
                headline = `${lastTier.tierLabel} Kulvarında İlk 3'tesin!`;
                body = `Harika başlangıç ${firstName}! ${lastTier.tierLabel} kulvarında ${lastTier.rank}. sırada yer aldın (${st.lastScore} puan). Bir sonraki deneme eklendiğinde puan grafiğin ve gelişim ivmen burada takip edilecek.`;
            } else if (lastTier && lastTier.rank <= 3 && lastTier.total >= 2 && !hasBaraj) {
                tone = 'amber';
                headline = `🎯 ${lastTier.tierLabel} ${lastTier.rank}. Sırada — Baraja Çok Yakın!`;
                body = `Güzel gayret ${firstName}! ${lastTier.tierLabel} içinde ${lastTier.rank}. sıraya yerleştin (${st.lastScore} puan). Kürsü madalyası için 50 geçme barajına yalnızca ${missingBarajPts} puan kaldı — bir sonraki denemede barajı aşıp madalyanı alabilirsin!`;
            } else {
                tone = 'blue';
                headline = `Gelişim Yolculuğun Başladı!`;
                body = `${firstName}, ilk denemede ${st.lastScore} puan ortalamayla güzel bir başlangıç yaptın. Her öğrencinin rakibi kendisidir — bir sonraki denemede kendi puanını geçmek için eksik konulara odaklanalım.`;
            }
        } else if (lastTier?.isStars && starStreak >= 2) {
            tone = 'gold';
            headline = `★ Üst Üste ${starStreak} Denemedir Yıldızlar Onur Listesi'ndesin!`;
            const changeBit = st.diffLast > 0
                ? `Üstelik ortalamanı +${st.diffLast} puan daha artırarak ${st.prevScore} → ${st.lastScore} yaptın.`
                : (st.diffLast === 0 ? `Ortalamanı (${st.lastScore}) istikrarla korudun.` : `Bu denemede ${st.lastScore} puanla yine tüm derslerini geçmeyi başardın.`);
            body = `Muhteşem istikrar ${firstName}! ${changeBit} Disiplinli çalışmanla örnek oluyorsun, aynen devam!`;
        } else if (lastTier?.isStars && (!prevTier || !prevTier.isStars)) {
            tone = 'gold';
            headline = `★ Yıldızlar Onur Listesi'ne Hoş Geldin!`;
            const fromTxt = prevTier ? `Önceki denemede ${prevTier.tierLabel} kulvarında (${prevTier.rank}. sıra) yer alıyordun; ` : '';
            body = `Tebrikler ${firstName}! ${fromTxt}bu denemede puanını ${st.prevScore} → ${st.lastScore} (+${st.diffLast}) yükselterek tüm derslerini geçtin ve ⭐ Yıldızlar Onur Listesi'ne adını yazdırdın!`;
        } else if (lastTier && !lastTier.isStars && lastTier.rank === 1 && lastTier.total >= 2 && hasBaraj) {
            // Kulvar Birincisi (50+ barajı aşan) — puanı düşmüş olsa bile ÖNCE birinciliğini kutla!
            tone = 'gold';
            const rangeBit = lastTier.creditRange ? ` (${lastTier.creditRange})` : '';
            headline = `🥇 ${lastTier.tierLabel} Birincisi!`;
            if (st.diffLast > 0) {
                body = `Harikasın ${firstName}! Puanını +${st.diffLast} artırarak (${st.prevScore} → ${st.lastScore}) ${lastTier.tierLabel}${rangeBit} 1.'si oldun! Bir sonraki hedefin: tüm derslerini geçip ⭐ Yıldızlar Kulvarı'na yükselmek.`;
            } else if (st.diffLast === 0) {
                body = `Tebrikler ${firstName}! ${st.lastScore} puanlık istikrarlı performansınla ${lastTier.tierLabel}${rangeBit} 1. sırasındasın! Küçük bir dokunuşla ⭐ Yıldızlar Kulvarı çok yakın.`;
            } else {
                const pastBit = pastStarExam ? `${pastStarExam.examName} denemesinde ⭐ Yıldızlar Kulvarı'ndaydın ve ` : '';
                body = `Tebrikler ${firstName}! ${pastBit}bu denemede ${lastTier.tierLabel}${rangeBit} 1.'si oldun! Puanında küçük bir dalgalanma olsa da (${st.prevScore} → ${st.lastScore}) liderliğini korudun — çok yakında yeniden ⭐ Yıldızlar Kulvarı'ndasın!`;
            }
        } else if (lastTier && !lastTier.isStars && lastTier.rank === 1 && lastTier.total >= 2 && !hasBaraj) {
            // Kulvarda 1. sırada ama 50 geçme barajı altında: dürüst + motive edici hedef
            tone = 'amber';
            const rangeBit = lastTier.creditRange ? ` (${lastTier.creditRange})` : '';
            headline = `🎯 ${lastTier.tierLabel} 1. Sırada — Baraja Çok Yakın!`;
            body = `Güzel gayret ${firstName}! ${lastTier.tierLabel}${rangeBit} içinde 1. sırada yer aldın (${st.lastScore} puan). Kürsü madalyası için 50 geçme barajına yalnızca ${missingBarajPts} puan kaldı — bir sonraki denemede barajı aşıp altın madalyanı alabilirsin!`;
        } else if (st.diffLast > 0) {
            tone = 'emerald';
            headline = st.crossedPass
                ? `🎯 50 Barajını Aştın — Kendi Rekorunu Kırdın!`
                : (isPersonalBest ? `📈 Kendi Rekorunu Tazeledin (+${st.diffLast} Puan)!` : `📈 Harika Yükseliş (+${st.diffLast} Puan)!`);
            const kulvarBit = (lastTier && lastTier.rank <= 3 && lastTier.total >= 3)
                ? (hasBaraj
                    ? ` Bu performansla ${lastTier.tierLabel} içinde ${lastTier.rank}. sıraya yerleştin.`
                    : ` ${lastTier.tierLabel} içinde ${lastTier.rank}. sıraya yükseldin; kürsü madalyası için 50 barajına yalnızca ${missingBarajPts} puan kaldı!`)
                : '';
            const courseBit = topCourse ? ` Özellikle ${topCourse.courseName} dersindeki +${topCourse.delta} puanlık sıçraman dikkat çekiyor.` : '';
            body = `Tebrikler ${firstName}! Önceki denemeye göre puanını +${st.diffLast} artırarak ${st.prevScore} → ${st.lastScore} yaptın.${kulvarBit}${courseBit} Bu ivmeyle hedefine adım adım yaklaşıyorsun!`;
        } else if (st.diffLast === 0) {
            tone = 'blue';
            headline = `⚖️ Puanını Korudun (${st.lastScore} Puan) — Sıçramaya Hazırsın!`;
            const pastBit = pastStarExam
                ? `${pastStarExam.examName} denemesinde ⭐ Yıldızlar Kulvarı'ndaydın; `
                : (pastTopRankExam ? `${pastTopRankExam.examName} denemesinde ${pastTopRankExam.tier.tierLabel} ${pastTopRankExam.tier.rank}.'siydin; ` : '');
            body = `${firstName}, ${pastBit}ortalamanı (${st.lastScore}) korudun. Yanlış yapılan 1-2 konunun kısa bir tekrarıyla bir sonraki denemede kolayca yukarı sıçrayabilirsin.`;
        } else {
            // Düşüş yaşayan öğrenciyi kırmadan, kulvar derecesini veya geçmiş başarısını hatırlatarak motive et!
            tone = 'amber';
            if (lastTier && !lastTier.isStars && lastTier.rank <= 3 && lastTier.total >= 3 && hasBaraj) {
                const medal = lastTier.rank === 2 ? '🥈' : '🥉';
                headline = `${medal} ${lastTier.tierLabel} ${lastTier.rank}.'si — Gücün Yerinde!`;
                body = `Tebrikler ${firstName}! Puanında küçük bir dalgalanma olsa da (${st.prevScore} → ${st.lastScore}) ${lastTier.tierLabel} içinde ${lastTier.rank}. sırada yer aldın. Eksik 1-2 konuya göz atıp bir sonraki denemede rekorunu yeniden kırabilirsin!`;
            } else if (lastTier && !lastTier.isStars && lastTier.rank <= 3 && lastTier.total >= 2 && !hasBaraj) {
                headline = `🎯 ${lastTier.tierLabel} ${lastTier.rank}. Sırada — Hedef 50+ Barajı!`;
                body = `${firstName}, ${lastTier.tierLabel} içinde ${lastTier.rank}. sırada yer aldın (${st.prevScore} → ${st.lastScore}). Kürsü madalyası için 50 geçme barajına yalnızca ${missingBarajPts} puan var — eksik 1-2 konuya kısa bir tekrarla bir sonraki denemede barajı aşabilirsin!`;
            } else if (pastStarExam) {
                headline = `💪 Potansiyelini Kanıtladın — Yeniden Yıldızlar'a!`;
                body = `Unutma ${firstName}: ${pastStarExam.examName} denemesinde ⭐ Yıldızlar Kulvarı'ndaydın! Bu denemede puanın biraz gerilese de (${st.prevScore} → ${st.lastScore}) o güce sahip olduğunu zaten gösterdin. Küçük bir tekrarla yeniden zirveye dönebilirsin.`;
            } else if (pastTopRankExam) {
                headline = `💪 Zirve Gücün Sende — Kısa Bir Tekrarla Geri Dön!`;
                body = `Unutma ${firstName}: ${pastTopRankExam.examName} denemesinde ${pastTopRankExam.tier.tierLabel} ${pastTopRankExam.tier.rank}.'siydin! Bu denemede birkaç derste küçük bir aksama olmuş (${st.prevScore} → ${st.lastScore}). Eksik başlıklara göz atıp bir sonraki denemede kendi rekorunu yeniden geçelim!`;
            } else {
                headline = `💪 Bir Aksama Yolculuğu Durdurmaz — Toparlanma Zamanı!`;
                const courseBit = topCourse ? ` Buna rağmen ${topCourse.courseName} dersinde +${topCourse.delta} puan yükselmen harika.` : '';
                body = `${firstName}, bu denemede ${Math.abs(st.diffLast)} puanlık küçük bir dalgalanma olmuş (${st.prevScore} → ${st.lastScore}).${courseBit} Her öğrencinin rakibi kendisidir; puan kaybı olan derslere kısa bir tekrar ayırırsan bir sonraki denemede çok daha güçlü dönersin.`;
            }
        }

        // 🎯 Küçük Hedef (40 puanlık baraja 1 soru kalmış dersler)
        const nearPassCourses = (courseProg || []).filter(cp => cp.lastScore === 40);
        const closePassCourses = (courseProg || []).filter(cp => cp.lastScore === 30);
        let smallGoalNote = '';
        if (nearPassCourses.length > 0) {
            const names = nearPassCourses.slice(0, 3).map(c => c.courseName).join(', ');
            const more = nearPassCourses.length > 3 ? ` (+${nearPassCourses.length - 3} ders)` : '';
            smallGoalNote = `🎯 Küçük Hedef: ${names}${more} ${nearPassCourses.length === 1 ? 'dersinde' : 'derslerinde'} 50 geçme barajına sadece 1 soru kaldı! Kısa bir tekrarla bu ${nearPassCourses.length === 1 ? 'dersi' : 'dersleri'} hemen geçebilirsin.`;
        } else if (closePassCourses.length > 0 && !lastTier?.isStars) {
            const names = closePassCourses.slice(0, 2).map(c => c.courseName).join(', ');
            smallGoalNote = `🎯 Küçük Hedef: ${names} ${closePassCourses.length === 1 ? 'dersinde' : 'derslerinde'} 2 doğru daha yaparsan 50 barajını aşıyorsun!`;
        } else if (lastTier?.isStars) {
            smallGoalNote = st.lastScore >= 85
                ? `🏆 Tüm derslerini geçtin ve 85+ üstün başarı bandındasın — bu zirveyi koru!`
                : `🏆 Tüm derslerinden barajı geçtin! Bir sonraki hedefin: ortalamanı 85+ bandına taşımak.`;
        } else if (topCourse) {
            smallGoalNote = `🚀 En Çok Yükselen Dersin: ${topCourse.courseName} (${topCourse.prevScore} → ${topCourse.lastScore}, +${topCourse.delta} puan). Aynı çalışma yöntemini diğer derslere de uygula!`;
        }

        return { headline, body, smallGoalNote, tone, lastTier };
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
            const tierTxt = st.lastTier ? ` • ${formatTierShort(st.lastTier)}` : '';
            pEls.stModalMeta.textContent = `${st.attendedCount} denemeye katıldı • ${diffTxt}${tierTxt}`;
        }

        // Bireysel Ders Gelişim Tablosu
        const courseProg = buildStudentCourseProgression(st, model.activeExams);
        if (pEls.stModalCourses) {
            pEls.stModalCourses.innerHTML = courseProg.map(cp => {
                const histStr = cp.entries.map(e => `${e.score}`).join(' → ');
                const nearBadge = cp.lastScore === 40
                    ? `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800" title="Baraja 1 soru kaldı">1 soru kaldı</span>`
                    : '';
                const badge = cp.delta === null
                    ? `<span class="text-[10.5px] font-bold px-2 py-0.5 rounded-full ${cp.lastScore >= 50 ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'}">${cp.lastScore} Puan</span>`
                    : (cp.delta > 0
                        ? `<span class="text-[10.5px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700">▲ +${cp.delta}</span>`
                        : (cp.delta < 0
                            ? `<span class="text-[10.5px] font-extrabold px-2 py-0.5 rounded-full bg-rose-100 text-rose-700">▼ ${cp.delta}</span>`
                            : `<span class="text-[10.5px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">= 0</span>`));
                return `
                    <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs">
                        <span class="font-bold text-slate-800 truncate">${esc(cp.courseName)}</span>
                        <div class="flex items-center gap-1.5 shrink-0">
                            ${nearBadge}
                            <span class="text-slate-600 font-semibold">${histStr}</span>
                            ${badge}
                        </div>
                    </div>`;
            }).join('');
        }

        // Zengin Motive Edici Değerlendirme + Küçük Hedef Kutusu
        if (pEls.stModalComment) {
            const mot = buildStudentMotivation(st, model.activeExams, courseProg);
            const toneStyles = {
                gold: 'bg-amber-50 border-amber-300 text-amber-950',
                emerald: 'bg-emerald-50 border-emerald-200 text-emerald-950',
                amber: 'bg-orange-50 border-orange-200 text-orange-950',
                blue: 'bg-blue-50 border-blue-200 text-blue-950'
            };
            pEls.stModalComment.className = `p-3.5 rounded-xl border text-xs leading-relaxed space-y-1.5 ${toneStyles[mot.tone] || toneStyles.blue}`;
            pEls.stModalComment.innerHTML = `
                <div class="font-extrabold text-[12.5px]">${esc(mot.headline)}</div>
                <div class="font-medium opacity-90">${esc(mot.body)}</div>
                ${mot.smallGoalNote ? `<div class="pt-1.5 mt-1 border-t border-current/15 font-bold text-[11.5px]">${esc(mot.smallGoalNote)}</div>` : ''}
            `;
        }

        pEls.studentModal.classList.remove('hidden');

        requestAnimationFrame(() => {
            drawTrendChartOnCanvas(
                pEls.stModalCanvas,
                model.activeExams.map(e => splitExamTitleAndDate(e)),
                st.scoresByExam,
                { height: 195, accent: '#be123c' }
            );
        });
    }

    function wrapCanvasText(ctx, text, maxWidth) {
        const words = String(text || '').split(/\s+/).filter(Boolean);
        const lines = [];
        let cur = '';
        for (const w of words) {
            const test = cur ? `${cur} ${w}` : w;
            if (ctx.measureText(test).width > maxWidth && cur) {
                lines.push(cur);
                cur = w;
            } else {
                cur = test;
            }
        }
        if (cur) lines.push(cur);
        return lines;
    }

    function drawRoundedRect(ctx, x, y, w, h, r) {
        const rad = Math.min(r, w / 2, h / 2);
        ctx.beginPath();
        ctx.moveTo(x + rad, y);
        ctx.lineTo(x + w - rad, y);
        ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
        ctx.lineTo(x + w, y + h - rad);
        ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
        ctx.lineTo(x + rad, y + h);
        ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
        ctx.lineTo(x, y + rad);
        ctx.quadraticCurveTo(x, y, x + rad, y);
        ctx.closePath();
    }

    function renderStudentProgressCardCanvas(st, activeExams, scale = 2.4) {
        const W = Math.round(595 * scale);
        const H = Math.round(842 * scale);
        const cnv = document.createElement('canvas');
        cnv.width = W;
        cnv.height = H;
        const ctx = cnv.getContext('2d');
        const m = 30 * scale;
        const contentW = W - m * 2;
        const bridge = getBridge();
        const courseProg = buildStudentCourseProgression(st, activeExams);
        const mot = buildStudentMotivation(st, activeExams, courseProg);
        const lastRec = st.lastRec;
        const prevRec = st.prevRec;
        const lastEx = activeExams[activeExams.length - 1];
        const reportDate = (lastEx && splitExamTitleAndDate(lastEx).date) || new Date().toLocaleDateString('tr-TR');

        // Arka plan
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, W, H);

        // 1. ÜST BAŞLIK BANDI (Selçuklu Lacivert + Altın Çizgi)
        const hdrH = 58 * scale;
        drawRoundedRect(ctx, m, 22 * scale, contentW, hdrH, 8 * scale);
        ctx.fillStyle = '#0f2942';
        ctx.fill();
        ctx.fillStyle = '#d4a238';
        ctx.fillRect(m, 22 * scale + hdrH - 3.5 * scale, contentW, 3.5 * scale);

        if (bridge?.drawEmblem) {
            bridge.drawEmblem(ctx, m + 12 * scale, 29 * scale, 40 * scale);
        }

        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.font = `800 ${Math.round(13.5 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText('BİREYSEL GELİŞİM VE TAKİP KARNESİ', m + 62 * scale, 42 * scale);

        ctx.fillStyle = '#cbd5e1';
        ctx.font = `600 ${Math.round(8.5 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText(
            st.dormitoryName ? `${st.dormitoryName}  •  Açık Lise Deneme Gelişim Analizi` : 'Açık Lise Deneme Gelişim Analizi',
            m + 62 * scale,
            60 * scale
        );

        ctx.fillStyle = '#fde68a';
        ctx.textAlign = 'right';
        ctx.font = `700 ${Math.round(8.2 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText(`Tarih: ${reportDate}`, W - m - 14 * scale, 42 * scale);
        ctx.fillStyle = '#94a3b8';
        ctx.font = `600 ${Math.round(7.5 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText(`${st.attendedCount} Deneme Kıyaslaması`, W - m - 14 * scale, 58 * scale);

        // 2. ÖĞRENCİ KİMLİK & KULVAR / DEĞİŞİM ROZET KARTI
        let curY = 90 * scale;
        const idH = 42 * scale;
        drawRoundedRect(ctx, m, curY, contentW, idH, 6 * scale);
        ctx.fillStyle = '#f8fafc';
        ctx.fill();
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = 1 * scale;
        ctx.stroke();

        ctx.textAlign = 'left';
        ctx.fillStyle = '#64748b';
        ctx.font = `700 ${Math.round(7.4 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText('ÖĞRENCİ ADI SOYADI', m + 12 * scale, curY + 12 * scale);

        ctx.fillStyle = '#0f172a';
        ctx.font = `800 ${Math.round(13.2 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText(st.studentName, m + 12 * scale, curY + 29 * scale);

        // Sağ tarafta yan yana rozetler: Kulvar / Yıldızlar + Puan Değişimi
        let rightCursor = W - m - 10 * scale;
        const karneHasBaraj = (st.lastScore || 0) >= 50;
        const isTop3Kulvar = !!(st.lastTier && !st.lastTier.isStars && st.lastTier.rank <= 3 && st.lastTier.total >= 2 && karneHasBaraj);
        if (st.diffLast !== null) {
            const softDip = st.diffLast < 0 && (st.lastTier?.isStars || isTop3Kulvar);
            const diffLbl = st.diffLast > 0
                ? `▲ +${st.diffLast} PUAN`
                : (st.diffLast < 0 ? (softDip ? `${st.prevScore} → ${st.lastScore} (${st.diffLast})` : `▼ ${st.diffLast} PUAN`) : '= SABİT');
            const bg = st.diffLast > 0 ? '#dcfce7' : (st.diffLast < 0 ? (softDip ? '#fff7ed' : '#ffe4e6') : '#f1f5f9');
            const br = st.diffLast > 0 ? '#86efac' : (st.diffLast < 0 ? (softDip ? '#fdba74' : '#fda4af') : '#cbd5e1');
            const fg = st.diffLast > 0 ? '#15803d' : (st.diffLast < 0 ? (softDip ? '#c2410c' : '#be123c') : '#475569');
            ctx.font = `800 ${Math.round(8.4 * scale)}px "Segoe UI", Arial, sans-serif`;
            const bw = ctx.measureText(diffLbl).width + 18 * scale;
            const bx = rightCursor - bw;
            drawRoundedRect(ctx, bx, curY + 10 * scale, bw, 22 * scale, 11 * scale);
            ctx.fillStyle = bg;
            ctx.fill();
            ctx.strokeStyle = br;
            ctx.lineWidth = 1 * scale;
            ctx.stroke();
            ctx.fillStyle = fg;
            ctx.textAlign = 'center';
            ctx.fillText(diffLbl, bx + bw / 2, curY + 21 * scale);
            rightCursor = bx - 8 * scale;
        }

        if (st.lastTier) {
            const isFirst = !st.lastTier.isStars && st.lastTier.rank === 1 && st.lastTier.total >= 2 && karneHasBaraj;
            const isPodium = !st.lastTier.isStars && st.lastTier.rank <= 3 && st.lastTier.total >= 3 && karneHasBaraj;
            const isBarajTarget = !st.lastTier.isStars && st.lastTier.rank <= 3 && st.lastTier.total >= 2 && !karneHasBaraj;
            const kIcon = st.lastTier.badgeIcon ? `${st.lastTier.badgeIcon} ` : '';
            const tLbl = st.lastTier.isStars
                ? '⭐ YILDIZLAR ONUR LİSTESİ (%100)'
                : (isFirst
                    ? `🥇 ${kIcon}${st.lastTier.tierLabel} 1.'si`
                    : (isPodium
                        ? `${st.lastTier.rank === 2 ? '🥈' : '🥉'} ${kIcon}${st.lastTier.tierLabel} ${st.lastTier.rank}.'si`
                        : (isBarajTarget
                            ? `🎯 ${kIcon}${st.lastTier.tierLabel} ${st.lastTier.rank}. (Hedef 50+)`
                            : `${kIcon}${st.lastTier.tierLabel} • ${st.lastTier.rank}./${st.lastTier.total}`)));
            ctx.font = `800 ${Math.round(8.1 * scale)}px "Segoe UI", Arial, sans-serif`;
            const tw = ctx.measureText(tLbl).width + 18 * scale;
            const tx = rightCursor - tw;
            drawRoundedRect(ctx, tx, curY + 10 * scale, tw, 22 * scale, 11 * scale);
            const goldStyle = st.lastTier.isStars || isFirst;
            ctx.fillStyle = goldStyle ? '#fef3c7' : (isBarajTarget ? '#fff7ed' : (isPodium ? '#e0f2fe' : '#dbeafe'));
            ctx.fill();
            ctx.strokeStyle = goldStyle ? '#f59e0b' : (isBarajTarget ? '#fdba74' : (isPodium ? '#38bdf8' : '#93c5fd'));
            ctx.lineWidth = 1 * scale;
            ctx.stroke();
            ctx.fillStyle = goldStyle ? '#92400e' : (isBarajTarget ? '#9a3412' : (isPodium ? '#0369a1' : '#1d4ed8'));
            ctx.textAlign = 'center';
            ctx.fillText(tLbl, tx + tw / 2, curY + 21 * scale);
        }

        // 3. 4'LÜ ÖZET KPI KARTLARI
        curY += idH + 10 * scale;
        const kpiH = 44 * scale;
        const kpiGap = 8 * scale;
        const kpiW = (contentW - kpiGap * 3) / 4;
        const ecNow = lastRec ? (lastRec.earnedCredits || 0) : 0;
        const tcNow = lastRec ? (lastRec.totalCredits || 0) : 0;
        const ecPrev = prevRec ? (prevRec.earnedCredits || 0) : null;
        const ecDelta = ecPrev !== null ? (ecNow - ecPrev) : null;
        const isFirstPlace = !!(st.lastTier && !st.lastTier.isStars && st.lastTier.rank === 1 && st.lastTier.total >= 2 && karneHasBaraj);
        const isTop3BarajTarget = !!(st.lastTier && !st.lastTier.isStars && st.lastTier.rank <= 3 && st.lastTier.total >= 2 && !karneHasBaraj);
        const kIconSub = st.lastTier?.badgeIcon ? `${st.lastTier.badgeIcon} ` : '';
        const kulvarSub = st.lastTier?.isStars
            ? 'Tüm dersler geçildi'
            : (isTop3BarajTarget
                ? `Madalya için 50+ baraj hedefi`
                : `${kIconSub}${[st.lastTier?.tierShortName || st.lastTier?.tierLabel, st.lastTier?.creditRange].filter(Boolean).join(' • ') || 'Kredi kulvarı'}`);

        const kpis = [
            {
                label: 'SON ORTALAMA',
                val: `${st.lastScore} / 100`,
                sub: st.prevScore !== null ? `Önceki: ${st.prevScore} puan` : 'İlk deneme',
                bg: '#eff6ff', border: '#bfdbfe', color: '#1d4ed8'
            },
            {
                label: 'GEÇİLEN DERS',
                val: lastRec ? `${lastRec.passedCount} / ${lastRec.totalCourses}` : '—',
                sub: prevRec ? `Önceki: ${prevRec.passedCount}/${prevRec.totalCourses} ders` : '50+ puan barajı',
                bg: '#ecfdf5', border: '#a7f3d0', color: '#047857'
            },
            {
                label: 'KAZANILAN KREDİ',
                val: `${ecNow} / ${tcNow}`,
                sub: ecDelta !== null ? (ecDelta > 0 ? `+${ecDelta} kredi artış` : (ecDelta < 0 ? `${ecDelta} kredi` : 'Kredi sabit')) : 'Toplam kredi',
                bg: '#eef2ff', border: '#c7d2fe', color: '#3730a3'
            },
            {
                label: isFirstPlace ? 'KULVAR BİRİNCİSİ' : (isTop3BarajTarget ? 'BARAJ HEDEFİ (50+)' : 'GÜNCEL KULVAR'),
                val: st.lastTier?.isStars ? '★ Yıldızlar' : (st.lastTier ? `${isFirstPlace ? '🥇 ' : (isTop3BarajTarget ? '🎯 ' : '')}${st.lastTier.rank}. / ${st.lastTier.total}` : '—'),
                sub: kulvarSub,
                bg: (st.lastTier?.isStars || isFirstPlace) ? '#fffbeb' : (isTop3BarajTarget ? '#fff7ed' : '#f8fafc'),
                border: (st.lastTier?.isStars || isFirstPlace) ? '#fcd34d' : (isTop3BarajTarget ? '#fdba74' : '#cbd5e1'),
                color: (st.lastTier?.isStars || isFirstPlace) ? '#b45309' : (isTop3BarajTarget ? '#9a3412' : '#0f172a')
            }
        ];

        kpis.forEach((k, idx) => {
            const kx = m + idx * (kpiW + kpiGap);
            drawRoundedRect(ctx, kx, curY, kpiW, kpiH, 6 * scale);
            ctx.fillStyle = k.bg;
            ctx.fill();
            ctx.strokeStyle = k.border;
            ctx.lineWidth = 1 * scale;
            ctx.stroke();

            ctx.textAlign = 'center';
            ctx.fillStyle = '#475569';
            ctx.font = `700 ${Math.round(6.8 * scale)}px "Segoe UI", Arial, sans-serif`;
            ctx.fillText(k.label, kx + kpiW / 2, curY + 10.5 * scale);

            ctx.fillStyle = k.color;
            ctx.font = `800 ${Math.round(12.2 * scale)}px "Segoe UI", Arial, sans-serif`;
            ctx.fillText(k.val, kx + kpiW / 2, curY + 24.5 * scale);

            ctx.fillStyle = '#64748b';
            ctx.font = `600 ${Math.round(6.6 * scale)}px "Segoe UI", Arial, sans-serif`;
            ctx.fillText(k.sub, kx + kpiW / 2, curY + 36.5 * scale);
        });

        // 4. KİŞİSEL DEĞERLENDİRME & MOTİVASYON + KÜÇÜK HEDEF KUTUSU (Dinamik Yükseklik)
        curY += kpiH + 10 * scale;
        const tonePal = {
            gold:    { bg: '#fffbeb', border: '#fcd34d', bar: '#f59e0b', title: '#92400e', text: '#78350f' },
            emerald: { bg: '#ecfdf5', border: '#a7f3d0', bar: '#10b981', title: '#065f46', text: '#064e3b' },
            amber:   { bg: '#fff7ed', border: '#fed7aa', bar: '#f97316', title: '#9a3412', text: '#7c2d12' },
            blue:    { bg: '#eff6ff', border: '#bfdbfe', bar: '#3b82f6', title: '#1e40af', text: '#1e3a8a' }
        }[mot.tone] || { bg: '#eff6ff', border: '#bfdbfe', bar: '#3b82f6', title: '#1e40af', text: '#1e3a8a' };

        const textMaxW = contentW - 26 * scale;
        ctx.font = `600 ${Math.round(8.1 * scale)}px "Segoe UI", Arial, sans-serif`;
        const bodyLines = wrapCanvasText(ctx, mot.body, textMaxW);
        ctx.font = `700 ${Math.round(7.9 * scale)}px "Segoe UI", Arial, sans-serif`;
        const goalLines = mot.smallGoalNote ? wrapCanvasText(ctx, mot.smallGoalNote, textMaxW) : [];

        const lineH = 11.2 * scale;
        const motBoxH = (24 * scale) + (bodyLines.length * lineH) + (goalLines.length > 0 ? (8 * scale + goalLines.length * lineH) : 0) + 8 * scale;

        drawRoundedRect(ctx, m, curY, contentW, motBoxH, 6 * scale);
        ctx.fillStyle = tonePal.bg;
        ctx.fill();
        ctx.strokeStyle = tonePal.border;
        ctx.lineWidth = 1 * scale;
        ctx.stroke();

        // Sol vurgu çubuğu
        ctx.fillStyle = tonePal.bar;
        ctx.fillRect(m, curY + 2 * scale, 4 * scale, motBoxH - 4 * scale);

        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillStyle = tonePal.title;
        ctx.font = `800 ${Math.round(9.1 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText(mot.headline, m + 12 * scale, curY + 8 * scale);

        let ty = curY + 22 * scale;
        ctx.fillStyle = tonePal.text;
        ctx.font = `600 ${Math.round(8.1 * scale)}px "Segoe UI", Arial, sans-serif`;
        bodyLines.forEach(ln => {
            ctx.fillText(ln, m + 12 * scale, ty);
            ty += lineH;
        });

        if (goalLines.length > 0) {
            ty += 3 * scale;
            ctx.strokeStyle = tonePal.border;
            ctx.beginPath();
            ctx.moveTo(m + 12 * scale, ty);
            ctx.lineTo(W - m - 12 * scale, ty);
            ctx.stroke();
            ty += 5 * scale;
            ctx.fillStyle = tonePal.title;
            ctx.font = `700 ${Math.round(7.9 * scale)}px "Segoe UI", Arial, sans-serif`;
            goalLines.forEach(ln => {
                ctx.fillText(ln, m + 12 * scale, ty);
                ty += lineH;
            });
        }

        // 5. DENEMELERE GÖRE PUAN SEYRİ GRAFİĞİ
        curY += motBoxH + 10 * scale;
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#0f172a';
        ctx.textAlign = 'left';
        ctx.font = `800 ${Math.round(9.2 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText('DENEMELERE GÖRE PUAN SEYRİ', m, curY);
        curY += 7 * scale;

        const chartH = 128;
        const chartCnv = document.createElement('canvas');
        drawTrendChartOnCanvas(chartCnv, activeExams.map(e => splitExamTitleAndDate(e)), st.scoresByExam, {
            width: 535,
            height: chartH,
            scale,
            accent: '#be123c'
        });
        ctx.drawImage(chartCnv, m, curY, contentW, chartH * scale);
        ctx.strokeStyle = '#e2e8f0';
        ctx.lineWidth = 1 * scale;
        ctx.strokeRect(m, curY, contentW, chartH * scale);

        // 6. DENEME GEÇMİŞİ VE KULVAR ÖZETİ TABLOSU (Son 4 deneme sığar)
        curY += chartH * scale + 11 * scale;
        ctx.fillStyle = '#0f172a';
        ctx.textAlign = 'left';
        ctx.font = `800 ${Math.round(9.2 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText('DENEME GEÇMİŞİ VE KULVAR DURUMU', m, curY);
        curY += 7 * scale;

        const shownExams = activeExams.slice(-4);
        const shownOffset = Math.max(0, activeExams.length - shownExams.length);

        const thH = 18 * scale;
        ctx.fillStyle = '#14304a';
        ctx.fillRect(m, curY, contentW, thH);
        ctx.fillStyle = '#ffffff';
        ctx.font = `700 ${Math.round(7.4 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.textAlign = 'left';
        ctx.fillText('Deneme & Tarih', m + 8 * scale, curY + thH / 2);
        ctx.textAlign = 'center';
        ctx.fillText('Geçilen Ders', m + 198 * scale, curY + thH / 2);
        ctx.fillText('Kredi', m + 266 * scale, curY + thH / 2);
        ctx.fillText('Kulvar / Derece', m + 384 * scale, curY + thH / 2);
        ctx.fillText('Ortalama', m + 498 * scale, curY + thH / 2);
        curY += thH;

        const exRowH = 17.5 * scale;
        shownExams.forEach((ex, i) => {
            const realIdx = shownOffset + i;
            const rec = st.recordsByExam[realIdx];
            const tier = st.tiersByExam?.[realIdx];
            const parts = splitExamTitleAndDate(ex);
            ctx.fillStyle = i % 2 === 0 ? '#ffffff' : '#f8fafc';
            ctx.fillRect(m, curY, contentW, exRowH);
            ctx.strokeStyle = '#e2e8f0';
            ctx.strokeRect(m, curY, contentW, exRowH);

            const midY = curY + exRowH / 2;
            ctx.textAlign = 'left';
            ctx.fillStyle = '#0f172a';
            ctx.font = `700 ${Math.round(7.7 * scale)}px "Segoe UI", Arial, sans-serif`;
            const lbl = parts.date ? `${parts.name} (${parts.date})` : parts.name;
            ctx.fillText(lbl.slice(0, 32), m + 8 * scale, midY);

            ctx.textAlign = 'center';
            if (rec) {
                ctx.fillStyle = '#334155';
                ctx.font = `700 ${Math.round(7.6 * scale)}px "Segoe UI", Arial, sans-serif`;
                ctx.fillText(`${rec.passedCount} / ${rec.totalCourses}`, m + 198 * scale, midY);
                ctx.fillText(`${rec.earnedCredits || 0} / ${rec.totalCredits || 0}`, m + 266 * scale, midY);

                const tierIcon = tier?.badgeIcon ? `${tier.badgeIcon} ` : '';
                const rowHasBaraj = (rec.avgScore || 0) >= 50;
                const tierMedal = (rowHasBaraj && !tier?.isStars) ? (tier?.rank === 1 ? '🥇 ' : (tier?.rank === 2 ? '🥈 ' : (tier?.rank === 3 ? '🥉 ' : ''))) : '';
                const tierTxt = tier?.isStars
                    ? '⭐ Yıldızlar (%100)'
                    : (tier ? `${tierMedal}${tierIcon}${tier.tierShortName || tier.tierLabel} (${tier.rank}./${tier.total})` : '—');
                ctx.fillStyle = (tier?.isStars || (rowHasBaraj && tier?.rank === 1)) ? '#b45309' : '#1d4ed8';
                ctx.font = `700 ${Math.round(7.3 * scale)}px "Segoe UI", Arial, sans-serif`;
                ctx.fillText(tierTxt.slice(0, 32), m + 384 * scale, midY);

                ctx.fillStyle = rec.avgScore >= 50 ? '#047857' : '#be123c';
                ctx.font = `800 ${Math.round(8.6 * scale)}px "Segoe UI", Arial, sans-serif`;
                ctx.fillText(String(rec.avgScore), m + 498 * scale, midY);
            } else {
                ctx.fillStyle = '#94a3b8';
                ctx.font = `600 ${Math.round(7.4 * scale)}px "Segoe UI", Arial, sans-serif`;
                ctx.fillText('Katılmadı', m + 198 * scale, midY);
                ctx.fillText('—', m + 266 * scale, midY);
                ctx.fillText('—', m + 384 * scale, midY);
                ctx.fillText('—', m + 498 * scale, midY);
            }
            curY += exRowH;
        });

        // 7. DERS BAZLI GELİŞİM TABLOSU (Sütun başlıklı, net, okunaklı, tüm dersler eksiksiz!)
        const footerTopY = H - 32 * scale;
        if (courseProg.length > 0 && curY < footerTopY - 45 * scale) {
            curY += 12 * scale;
            ctx.textAlign = 'left';
            ctx.fillStyle = '#0f172a';
            ctx.font = `800 ${Math.round(9.2 * scale)}px "Segoe UI", Arial, sans-serif`;
            ctx.fillText(`DERS BAZLI GELİŞİM TABLOSU (${courseProg.length} DERS)`, m, curY);
            curY += 7 * scale;

            const tblExams = activeExams.slice(-4);
            const tblExamOffset = Math.max(0, activeExams.length - tblExams.length);

            if (courseProg.length <= 13) {
                // TAM GENİŞLİK FERAH TABLO (1–13 ders için ideal)
                const cThH = 23 * scale;
                ctx.fillStyle = '#14304a';
                ctx.fillRect(m, curY, contentW, cThH);

                const colNameW = 175 * scale;
                const colDeltaW = 68 * scale;
                const colStatusW = 76 * scale;
                const exColsW = contentW - colNameW - colDeltaW - colStatusW;
                const exColW = tblExams.length > 0 ? exColsW / tblExams.length : 0;

                ctx.fillStyle = '#ffffff';
                ctx.textBaseline = 'middle';
                ctx.textAlign = 'left';
                ctx.font = `700 ${Math.round(7.5 * scale)}px "Segoe UI", Arial, sans-serif`;
                ctx.fillText('Ders Adı', m + 8 * scale, curY + cThH / 2);

                ctx.textAlign = 'center';
                tblExams.forEach((ex, i) => {
                    const p = splitExamTitleAndDate(ex);
                    const cx = m + colNameW + exColW * (i + 0.5);
                    if (p.date) {
                        ctx.fillStyle = '#ffffff';
                        ctx.font = `700 ${Math.round(7.1 * scale)}px "Segoe UI", Arial, sans-serif`;
                        ctx.fillText(p.name.slice(0, 13), cx, curY + 8 * scale);
                        ctx.fillStyle = '#cbd5e1';
                        ctx.font = `600 ${Math.round(6.1 * scale)}px "Segoe UI", Arial, sans-serif`;
                        ctx.fillText(p.date, cx, curY + 16.5 * scale);
                    } else {
                        ctx.fillStyle = '#ffffff';
                        ctx.font = `700 ${Math.round(7.2 * scale)}px "Segoe UI", Arial, sans-serif`;
                        ctx.fillText(p.name.slice(0, 13), cx, curY + cThH / 2);
                    }
                });

                ctx.fillStyle = '#ffffff';
                ctx.font = `700 ${Math.round(7.5 * scale)}px "Segoe UI", Arial, sans-serif`;
                ctx.fillText('Değişim', m + colNameW + exColsW + colDeltaW / 2, curY + cThH / 2);
                ctx.fillText('Son Durum', m + colNameW + exColsW + colDeltaW + colStatusW / 2, curY + cThH / 2);
                curY += cThH;

                const availH = footerTopY - curY - 4 * scale;
                const cRowH = Math.max(14.5 * scale, Math.min(18.5 * scale, availH / Math.max(1, courseProg.length)));

                courseProg.forEach((cp, idx) => {
                    if (curY + cRowH > footerTopY) return;
                    const isNear = cp.lastScore === 40;
                    const isPass = cp.lastScore >= 50;
                    ctx.fillStyle = isNear ? '#fffbeb' : (idx % 2 === 0 ? '#ffffff' : '#f8fafc');
                    ctx.fillRect(m, curY, contentW, cRowH);
                    ctx.strokeStyle = '#e2e8f0';
                    ctx.lineWidth = 0.7 * scale;
                    ctx.beginPath();
                    ctx.moveTo(m, curY + cRowH);
                    ctx.lineTo(W - m, curY + cRowH);
                    ctx.stroke();

                    // Sol durum şeridi
                    ctx.fillStyle = isPass ? '#10b981' : (isNear ? '#f59e0b' : '#f43f5e');
                    ctx.fillRect(m, curY, 2.8 * scale, cRowH);

                    const midY = curY + cRowH / 2;
                    ctx.textAlign = 'left';
                    ctx.fillStyle = '#0f172a';
                    ctx.font = `700 ${Math.round(7.6 * scale)}px "Segoe UI", Arial, sans-serif`;
                    ctx.fillText(cp.courseName.slice(0, 28), m + 8 * scale, midY);

                    // Deneme puan sütunları
                    ctx.textAlign = 'center';
                    tblExams.forEach((_, i) => {
                        const realIdx = tblExamOffset + i;
                        const entry = cp.entries.find(e => e.examIdx === realIdx);
                        const cx = m + colNameW + exColW * (i + 0.5);
                        if (!entry) {
                            ctx.fillStyle = '#cbd5e1';
                            ctx.font = `600 ${Math.round(7.4 * scale)}px "Segoe UI", Arial, sans-serif`;
                            ctx.fillText('—', cx, midY);
                        } else {
                            ctx.fillStyle = entry.score >= 50 ? '#047857' : (entry.score === 40 ? '#b45309' : '#dc2626');
                            ctx.font = `800 ${Math.round(8 * scale)}px "Segoe UI", Arial, sans-serif`;
                            ctx.fillText(String(entry.score), cx, midY);
                        }
                    });

                    // Değişim hap rozeti
                    const dx = m + colNameW + exColsW + colDeltaW / 2;
                    const pillW = 46 * scale;
                    const pillH = Math.min(13 * scale, cRowH - 3.5 * scale);
                    if (cp.delta === null) {
                        ctx.fillStyle = '#94a3b8';
                        ctx.font = `600 ${Math.round(7 * scale)}px "Segoe UI", Arial, sans-serif`;
                        ctx.fillText('İlk', dx, midY);
                    } else {
                        const pBg = cp.delta > 0 ? '#dcfce7' : (cp.delta < 0 ? '#ffe4e6' : '#f1f5f9');
                        const pFg = cp.delta > 0 ? '#15803d' : (cp.delta < 0 ? '#be123c' : '#475569');
                        const pTxt = cp.delta > 0 ? `▲ +${cp.delta}` : (cp.delta < 0 ? `▼ ${cp.delta}` : '= 0');
                        drawRoundedRect(ctx, dx - pillW / 2, midY - pillH / 2, pillW, pillH, pillH / 2);
                        ctx.fillStyle = pBg;
                        ctx.fill();
                        ctx.fillStyle = pFg;
                        ctx.font = `800 ${Math.round(7.1 * scale)}px "Segoe UI", Arial, sans-serif`;
                        ctx.fillText(pTxt, dx, midY);
                    }

                    // Son Durum
                    const sx = m + colNameW + exColsW + colDeltaW + colStatusW / 2;
                    if (isPass) {
                        ctx.fillStyle = '#047857';
                        ctx.font = `700 ${Math.round(7.2 * scale)}px "Segoe UI", Arial, sans-serif`;
                        ctx.fillText('✓ Geçti', sx, midY);
                    } else if (isNear) {
                        ctx.fillStyle = '#b45309';
                        ctx.font = `800 ${Math.round(7 * scale)}px "Segoe UI", Arial, sans-serif`;
                        ctx.fillText('🎯 1 soru!', sx, midY);
                    } else {
                        ctx.fillStyle = '#be123c';
                        ctx.font = `700 ${Math.round(7.1 * scale)}px "Segoe UI", Arial, sans-serif`;
                        ctx.fillText('Tekrar', sx, midY);
                    }

                    curY += cRowH;
                });
            } else {
                // 14+ DERS İÇİN 2 SÜTUNLU BAŞLIKLI KOMPAKT TABLO
                const halfW = (contentW - 10 * scale) / 2;
                const cThH = 18 * scale;
                const prevLbl = tblExams.length >= 2 ? splitExamTitleAndDate(tblExams[tblExams.length - 2]).name.slice(0, 9) : 'Önceki';
                const lastLbl = tblExams.length >= 1 ? splitExamTitleAndDate(tblExams[tblExams.length - 1]).name.slice(0, 9) : 'Son';

                for (let col = 0; col < 2; col++) {
                    const hx = m + col * (halfW + 10 * scale);
                    ctx.fillStyle = '#14304a';
                    ctx.fillRect(hx, curY, halfW, cThH);
                    ctx.fillStyle = '#ffffff';
                    ctx.font = `700 ${Math.round(6.8 * scale)}px "Segoe UI", Arial, sans-serif`;
                    ctx.textAlign = 'left';
                    ctx.fillText('Ders Adı', hx + 6 * scale, curY + cThH / 2);
                    ctx.textAlign = 'center';
                    ctx.fillText(prevLbl, hx + halfW - 96 * scale, curY + cThH / 2);
                    ctx.fillText(lastLbl, hx + halfW - 60 * scale, curY + cThH / 2);
                    ctx.fillText('Fark', hx + halfW - 22 * scale, curY + cThH / 2);
                }
                curY += cThH;

                const availH = footerTopY - curY - 4 * scale;
                const totalRows = Math.ceil(courseProg.length / 2);
                const cRowH = Math.max(13.5 * scale, Math.min(17 * scale, availH / Math.max(1, totalRows)));

                courseProg.forEach((cp, idx) => {
                    const col = idx % 2;
                    const row = Math.floor(idx / 2);
                    const x = m + col * (halfW + 10 * scale);
                    const y = curY + row * cRowH;
                    if (y + cRowH > footerTopY) return;

                    const isNear = cp.lastScore === 40;
                    const isPass = cp.lastScore >= 50;
                    ctx.fillStyle = isNear ? '#fffbeb' : (row % 2 === 0 ? '#ffffff' : '#f8fafc');
                    ctx.fillRect(x, y, halfW, cRowH);
                    ctx.strokeStyle = '#e2e8f0';
                    ctx.strokeRect(x, y, halfW, cRowH);
                    ctx.fillStyle = isPass ? '#10b981' : (isNear ? '#f59e0b' : '#f43f5e');
                    ctx.fillRect(x, y, 2.5 * scale, cRowH);

                    const cy = y + cRowH / 2;
                    ctx.textAlign = 'left';
                    ctx.fillStyle = '#0f172a';
                    ctx.font = `700 ${Math.round(7 * scale)}px "Segoe UI", Arial, sans-serif`;
                    ctx.fillText(cp.courseName.slice(0, 20), x + 6 * scale, cy);

                    ctx.textAlign = 'center';
                    ctx.fillStyle = cp.prevScore === null ? '#cbd5e1' : (cp.prevScore >= 50 ? '#047857' : '#dc2626');
                    ctx.font = `700 ${Math.round(7.1 * scale)}px "Segoe UI", Arial, sans-serif`;
                    ctx.fillText(cp.prevScore === null ? '—' : String(cp.prevScore), x + halfW - 96 * scale, cy);

                    ctx.fillStyle = isPass ? '#047857' : (isNear ? '#b45309' : '#dc2626');
                    ctx.font = `800 ${Math.round(7.3 * scale)}px "Segoe UI", Arial, sans-serif`;
                    ctx.fillText(String(cp.lastScore), x + halfW - 60 * scale, cy);

                    const dTxt = cp.delta === null ? 'İlk' : (cp.delta > 0 ? `+${cp.delta}` : String(cp.delta));
                    ctx.fillStyle = cp.delta > 0 ? '#15803d' : (cp.delta < 0 ? '#be123c' : '#64748b');
                    ctx.font = `800 ${Math.round(7 * scale)}px "Segoe UI", Arial, sans-serif`;
                    ctx.fillText(dTxt, x + halfW - 22 * scale, cy);
                });
            }
        }

        // 8. ALT BİLGİ BANDI
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = 0.8 * scale;
        ctx.beginPath();
        ctx.moveTo(m, H - 28 * scale);
        ctx.lineTo(W - m, H - 28 * scale);
        ctx.stroke();
        ctx.fillStyle = '#64748b';
        ctx.textAlign = 'left';
        ctx.font = `600 ${Math.round(7.3 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText('Selçuklu Dijital • Hasbî Dijital Araçlar • Resmî kurum belgesi değildir', m, H - 16 * scale);
        ctx.textAlign = 'right';
        ctx.fillStyle = '#0f2942';
        ctx.font = `700 ${Math.round(7.3 * scale)}px "Segoe UI", Arial, sans-serif`;
        ctx.fillText('Her öğrencinin en büyük rakibi, dünkü kendisidir.', W - m, H - 16 * scale);

        return cnv;
    }

    function exportStudentProgressPDF() {
        const ctxData = pState.activeModalStudent;
        if (!ctxData || typeof window.jspdf === 'undefined') return;
        const { student: st, activeExams } = ctxData;
        const { jsPDF } = window.jspdf;
        const cnv = renderStudentProgressCardCanvas(st, activeExams, 2.5);

        const doc = new jsPDF({ orientation: 'p', unit: 'pt', format: [595, 842] });
        doc.addImage(cnv.toDataURL('image/png'), 'PNG', 0, 0, 595, 842, undefined, 'FAST');
        const blob = doc.output('blob');
        const outName = `${st.studentName} - Gelisim Karnesi.pdf`.replace(/[\\/:*?"<>|]/g, '');

        const courseProg = buildStudentCourseProgression(st, activeExams);
        const mot = buildStudentMotivation(st, activeExams, courseProg);
        const waLines = [
            `📈 *${st.studentName} — AÖL Gelişim Takibi*`,
            ...activeExams.map((ex, i) => {
                const p = splitExamTitleAndDate(ex);
                const lbl = p.date ? `${p.name} (${p.date})` : p.name;
                return `• ${lbl}: *${st.scoresByExam[i] !== null ? st.scoresByExam[i] + ' Puan' : 'Katılmadı'}*`;
            }),
            st.diffLast !== null ? `\nSon Değişim: *${st.diffLast > 0 ? '▲ +' + st.diffLast : (st.diffLast < 0 ? '▼ ' + st.diffLast : 'Sabit')} Puan*` : '',
            st.lastTier ? `Kulvar: *${formatTierShort(st.lastTier, st.lastScore)}*` : '',
            `\n💬 ${mot.body}`,
            mot.smallGoalNote ? `\n${mot.smallGoalNote}` : ''
        ].filter(Boolean).join('\n');

        const bridge = getBridge();
        if (bridge?.presentExportOutput) {
            bridge.presentExportOutput({
                title: `${st.studentName} — Gelişim Karnesi`,
                files: [{ name: outName, blob, mime: 'application/pdf' }],
                previewCanvas: cnv,
                whatsappText: waLines,
                toastMessage: 'Bireysel Gelişim Karnesi PDF olarak hazır!'
            });
        } else {
            doc.save(outName);
        }
    }

    async function exportAllStudentProgressPDFs() {
        const model = computeComparisonModel();
        if (model.students.length === 0 || typeof window.jspdf === 'undefined') {
            showToast('İndirilecek öğrenci kaydı bulunmuyor.', 'warning');
            return;
        }
        const rows = getFilteredSortedStudents(model);
        if (rows.length === 0) {
            showToast('Aktif filtrede öğrenci bulunmuyor.', 'warning');
            return;
        }

        const { jsPDF } = window.jspdf;
        const bridge = getBridge();
        const dormTitle = (model.examStats.find(e => e.dormitoryName)?.dormitoryName || '').trim();
        const doc = new jsPDF({ orientation: 'p', unit: 'pt', format: [595, 842] });
        let firstCanvas = null;

        bridge?.setExportProgress?.(true, 2, `Toptan gelişim karneleri hazırlanıyor (0/${rows.length})...`);
        await new Promise(r => setTimeout(r, 20));

        try {
            for (let i = 0; i < rows.length; i++) {
                const st = rows[i];
                const cnv = renderStudentProgressCardCanvas(st, model.activeExams, 2.0);
                if (!firstCanvas) firstCanvas = cnv;
                if (i > 0) doc.addPage([595, 842], 'p');
                // Çoklu öğrencide dosya boyutunu makul tutmak için yüksek kaliteli JPEG kullan
                doc.addImage(cnv.toDataURL('image/jpeg', 0.90), 'JPEG', 0, 0, 595, 842, undefined, 'FAST');

                if (i % 3 === 0 || i === rows.length - 1) {
                    const pct = Math.round(((i + 1) / rows.length) * 95);
                    bridge?.setExportProgress?.(true, pct, `Gelişim karnesi oluşturuluyor (${i + 1}/${rows.length}): ${st.studentName}`);
                    await new Promise(r => setTimeout(r, 0));
                }
            }

            bridge?.setExportProgress?.(true, 100, 'PDF paketi tamamlanıyor...');
            const blob = doc.output('blob');
            const outName = `${dormTitle ? dormTitle + ' - ' : ''}Toptan Gelisim Karneleri (${rows.length} Ogrenci).pdf`.replace(/[\\/:*?"<>|]/g, '');

            if (bridge?.presentExportOutput) {
                bridge.presentExportOutput({
                    title: `Toptan Gelişim Karneleri (${rows.length} Öğrenci)`,
                    files: [{ name: outName, blob, mime: 'application/pdf' }],
                    previewCanvas: firstCanvas,
                    toastMessage: `${rows.length} öğrencinin Gelişim Karnesi tek PDF'te hazırlandı!`
                });
            } else {
                doc.save(outName);
            }
        } catch (err) {
            console.error('Toptan gelişim karnesi hatası:', err);
            showToast('Toptan karne oluşturulurken bir hata oluştu.', 'error');
        } finally {
            bridge?.setExportProgress?.(false);
        }
    }

    // =========================================================================
    // 6. SINIF GELİŞİM RAPORU (PDF & EXCEL)
    // =========================================================================

    function exportClassProgressPDF() {
        const model = computeComparisonModel();
        if (model.students.length === 0 || typeof window.jspdf === 'undefined') return;
        const { jsPDF } = window.jspdf;
        const bridge = getBridge();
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
        const lastEx = model.examStats[model.examStats.length - 1];
        const reportDate = (lastEx && lastEx.fullDate) || new Date().toLocaleDateString('tr-TR');
        const starsCount = model.students.filter(s => s.lastTier?.isStars).length;
        const upPct = model.comparableCount > 0 ? Math.round((model.upCount / model.comparableCount) * 100) : 0;

        const doc = new jsPDF({ orientation: 'p', unit: 'pt', format: [ptW, ptH] });
        let firstCanvas = null;

        const maxFirst = 17;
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

            let curY = 20 * scale;
            if (page === 1) {
                // 1. SAYFA: Selçuklu Lacivert + Altın Kurumsal Başlık Bandı + Logo
                const hdrH = 56 * scale;
                drawRoundedRect(ctx, m, curY, contentW, hdrH, 8 * scale);
                ctx.fillStyle = '#0f2942';
                ctx.fill();
                ctx.fillStyle = '#d4a238';
                ctx.fillRect(m, curY + hdrH - 3.5 * scale, contentW, 3.5 * scale);

                if (bridge?.drawEmblem) {
                    bridge.drawEmblem(ctx, m + 12 * scale, curY + 7 * scale, 38 * scale);
                }

                ctx.fillStyle = '#ffffff';
                ctx.textAlign = 'left';
                ctx.textBaseline = 'middle';
                ctx.font = `800 ${Math.round(13.2 * scale)}px "Segoe UI", Arial, sans-serif`;
                ctx.fillText('SINIF GELİŞİM VE SINAV KIYASLAMA RAPORU', m + 60 * scale, curY + 20 * scale);

                ctx.fillStyle = '#cbd5e1';
                ctx.font = `600 ${Math.round(8.4 * scale)}px "Segoe UI", Arial, sans-serif`;
                ctx.fillText(
                    dormTitle ? `${dormTitle}  •  Açık Lise Deneme Gelişim Analizi` : 'Açık Lise Deneme Gelişim Analizi',
                    m + 60 * scale,
                    curY + 38 * scale
                );

                ctx.fillStyle = '#fde68a';
                ctx.textAlign = 'right';
                ctx.font = `700 ${Math.round(8.1 * scale)}px "Segoe UI", Arial, sans-serif`;
                ctx.fillText(`Tarih: ${reportDate}`, W - m - 14 * scale, curY + 20 * scale);
                ctx.fillStyle = '#94a3b8';
                ctx.font = `600 ${Math.round(7.4 * scale)}px "Segoe UI", Arial, sans-serif`;
                ctx.fillText(`${model.examStats.length} Deneme • ${rows.length} Öğrenci`, W - m - 14 * scale, curY + 36 * scale);

                curY += hdrH + 10 * scale;

                // 4'lü Sınıf Özet KPI Şeridi
                const kpiH = 42 * scale;
                const kpiGap = 8 * scale;
                const kpiW = (contentW - kpiGap * 3) / 4;
                const deltaTxt = model.classAvgDelta !== null
                    ? `${model.classAvgDelta > 0 ? '▲ +' : (model.classAvgDelta < 0 ? '▼ ' : '= ')}${fmtDec(Math.abs(model.classAvgDelta))} puan değişim`
                    : 'Tek sınav ortalaması';
                const kpis = [
                    {
                        label: 'SINIF ORTALAMASI',
                        val: model.examStats.length >= 2 ? `${fmtDec(model.firstExamAvg)} → ${fmtDec(model.lastExamAvg)}` : fmtDec(model.lastExamAvg),
                        sub: deltaTxt,
                        bg: '#eff6ff', border: '#bfdbfe', color: '#1d4ed8'
                    },
                    {
                        label: 'YÜKSELEN ÖĞRENCİ',
                        val: model.comparableCount > 0 ? `${model.upCount} / ${model.comparableCount}` : '—',
                        sub: model.comparableCount > 0 ? `%${upPct} puanını yükseltti` : 'Kıyaslama bekleniyor',
                        bg: '#ecfdf5', border: '#a7f3d0', color: '#047857'
                    },
                    {
                        label: '★ YILDIZLAR (%100)',
                        val: `${starsCount} Öğrenci`,
                        sub: 'Tüm derslerini geçenler',
                        bg: '#fffbeb', border: '#fcd34d', color: '#b45309'
                    },
                    {
                        label: 'BARAJI YENİ AŞAN',
                        val: `${model.crossedCount} Öğrenci`,
                        sub: '50 puan üstüne çıkanlar',
                        bg: '#eef2ff', border: '#c7d2fe', color: '#3730a3'
                    }
                ];

                kpis.forEach((k, idx) => {
                    const kx = m + idx * (kpiW + kpiGap);
                    drawRoundedRect(ctx, kx, curY, kpiW, kpiH, 6 * scale);
                    ctx.fillStyle = k.bg;
                    ctx.fill();
                    ctx.strokeStyle = k.border;
                    ctx.lineWidth = 1 * scale;
                    ctx.stroke();

                    ctx.textAlign = 'center';
                    ctx.fillStyle = '#475569';
                    ctx.font = `700 ${Math.round(6.6 * scale)}px "Segoe UI", Arial, sans-serif`;
                    ctx.fillText(k.label, kx + kpiW / 2, curY + 10 * scale);

                    ctx.fillStyle = k.color;
                    ctx.font = `800 ${Math.round(11.4 * scale)}px "Segoe UI", Arial, sans-serif`;
                    ctx.fillText(k.val, kx + kpiW / 2, curY + 23.5 * scale);

                    ctx.fillStyle = '#64748b';
                    ctx.font = `600 ${Math.round(6.4 * scale)}px "Segoe UI", Arial, sans-serif`;
                    ctx.fillText(k.sub, kx + kpiW / 2, curY + 35 * scale);
                });

                curY += kpiH + 10 * scale;

                // Grafik
                const chartCnv = document.createElement('canvas');
                drawTrendChartOnCanvas(chartCnv, model.examStats.map(e => ({ name: e.shortName, date: e.fullDate })), model.examStats.map(e => Number(e.avg.toFixed(1))), {
                    width: 539,
                    height: 142,
                    scale,
                    accent: '#2563eb'
                });
                ctx.drawImage(chartCnv, m, curY, contentW, 142 * scale);
                ctx.strokeStyle = '#e2e8f0';
                ctx.strokeRect(m, curY, contentW, 142 * scale);
                curY += 152 * scale;
            } else {
                // 2+ SAYFA: Kompakt Şık Devam Başlığı + Logo
                const chH = 34 * scale;
                drawRoundedRect(ctx, m, curY, contentW, chH, 6 * scale);
                ctx.fillStyle = '#0f2942';
                ctx.fill();
                ctx.fillStyle = '#d4a238';
                ctx.fillRect(m, curY + chH - 2.5 * scale, contentW, 2.5 * scale);

                if (bridge?.drawEmblem) {
                    bridge.drawEmblem(ctx, m + 8 * scale, curY + 5 * scale, 22 * scale);
                }
                ctx.fillStyle = '#ffffff';
                ctx.textAlign = 'left';
                ctx.textBaseline = 'middle';
                ctx.font = `800 ${Math.round(10 * scale)}px "Segoe UI", Arial, sans-serif`;
                ctx.fillText(`SINIF GELİŞİM RAPORU (Devam)${dormTitle ? ' • ' + dormTitle : ''}`, m + 38 * scale, curY + chH / 2 - 1 * scale);
                ctx.fillStyle = '#fde68a';
                ctx.textAlign = 'right';
                ctx.font = `700 ${Math.round(7.6 * scale)}px "Segoe UI", Arial, sans-serif`;
                ctx.fillText(`Sayfa ${page} • ${reportDate}`, W - m - 10 * scale, curY + chH / 2 - 1 * scale);

                curY += chH + 10 * scale;
            }

            // Tablo Başlığı (Kulvar sembollü + 2 satırlı tam tarihli sütunlar + Puan Farkı + Geçilen Ders)
            const thH = 26 * scale;
            ctx.fillStyle = '#14304a';
            ctx.fillRect(m, curY, contentW, thH);

            const colRankW = 22 * scale;
            const colNameW = 132 * scale;
            const colKulvarW = 92 * scale;
            const colDiffW = 54 * scale;
            const colPassedW = 72 * scale;
            const examsAreaW = contentW - colRankW - colNameW - colKulvarW - colDiffW - colPassedW;
            const exStep = examCols.length > 0 ? examsAreaW / examCols.length : 0;

            ctx.fillStyle = '#ffffff';
            ctx.textBaseline = 'middle';
            ctx.font = `bold ${Math.round(7.2 * scale)}px "Segoe UI", Arial, sans-serif`;
            ctx.textAlign = 'center';
            ctx.fillText('#', m + colRankW / 2, curY + thH / 2);
            ctx.textAlign = 'left';
            ctx.fillText('Öğrenci Adı Soyadı', m + colRankW + 4 * scale, curY + thH / 2);
            ctx.textAlign = 'center';
            ctx.fillText('Kulvar / Derece', m + colRankW + colNameW + colKulvarW / 2, curY + thH / 2);
            examCols.forEach((ex, i) => {
                const cx = m + colRankW + colNameW + colKulvarW + exStep * (i + 0.5);
                if (ex.fullDate) {
                    ctx.fillStyle = '#ffffff';
                    ctx.font = `bold ${Math.round(7 * scale)}px "Segoe UI", Arial, sans-serif`;
                    ctx.fillText(ex.shortName.slice(0, 13), cx, curY + 9 * scale);
                    ctx.fillStyle = '#cbd5e1';
                    ctx.font = `600 ${Math.round(6.1 * scale)}px "Segoe UI", Arial, sans-serif`;
                    ctx.fillText(ex.fullDate, cx, curY + 19 * scale);
                } else {
                    ctx.fillStyle = '#ffffff';
                    ctx.font = `bold ${Math.round(7 * scale)}px "Segoe UI", Arial, sans-serif`;
                    ctx.fillText(ex.shortName.slice(0, 13), cx, curY + thH / 2);
                }
            });
            ctx.fillStyle = '#ffffff';
            ctx.font = `bold ${Math.round(7.2 * scale)}px "Segoe UI", Arial, sans-serif`;
            ctx.fillText('Puan Farkı', m + colRankW + colNameW + colKulvarW + examsAreaW + colDiffW / 2, curY + thH / 2);
            ctx.fillText('Geçilen Ders', m + colRankW + colNameW + colKulvarW + examsAreaW + colDiffW + colPassedW / 2, curY + thH / 2);
            curY += thH;

            const rowH = 20 * scale;
            chunk.forEach((st, i) => {
                const gRank = offset + i + 1;
                const isStar = !!st.lastTier?.isStars;
                const isFirst = !isStar && st.lastTier?.rank === 1 && st.lastTier?.total >= 2;
                ctx.fillStyle = isStar ? '#fffdf2' : (isFirst ? '#fefce8' : (i % 2 === 0 ? '#ffffff' : '#f8fafc'));
                ctx.fillRect(m, curY, contentW, rowH);
                if (isStar || isFirst) {
                    ctx.fillStyle = '#f59e0b';
                    ctx.fillRect(m, curY, 2.5 * scale, rowH);
                }
                ctx.strokeStyle = '#e2e8f0';
                ctx.beginPath();
                ctx.moveTo(m, curY + rowH);
                ctx.lineTo(W - m, curY + rowH);
                ctx.stroke();

                const midY = curY + rowH / 2;
                ctx.textAlign = 'center';
                ctx.fillStyle = '#475569';
                ctx.font = `bold ${Math.round(7.5 * scale)}px "Segoe UI", Arial, sans-serif`;
                ctx.fillText(String(gRank), m + colRankW / 2, midY);

                ctx.textAlign = 'left';
                ctx.fillStyle = '#0f172a';
                ctx.font = `bold ${Math.round(7.5 * scale)}px "Segoe UI", Arial, sans-serif`;
                const nameTxt = st.crossedPass ? `${st.studentName.slice(0, 19)} 🎯` : st.studentName.slice(0, 21);
                ctx.fillText(nameTxt, m + colRankW + 4 * scale, midY);

                // Kulvar / Derece Rozeti (sembol + ilk 3 madalyası)
                const kCenterX = m + colRankW + colNameW + colKulvarW / 2;
                ctx.textAlign = 'center';
                if (st.lastTier) {
                    const t = st.lastTier;
                    const icon = t.badgeIcon || (t.isStars ? '⭐' : '🏆');
                    const sName = (t.tierShortName || t.tierLabel || 'Kulvar').slice(0, 11);
                    const hasBaraj = (st.lastScore || 0) >= 50;
                    let kTxt = `${icon} ${sName}`;
                    let kBg = '#f1f5f9';
                    let kFg = '#475569';
                    if (t.isStars) {
                        kTxt = '⭐ Yıldızlar';
                        kBg = '#fef3c7';
                        kFg = '#92400e';
                    } else if (hasBaraj && t.rank === 1 && t.total >= 2) {
                        kTxt = `🥇 ${icon} ${sName} 1.`;
                        kBg = '#fef3c7';
                        kFg = '#92400e';
                    } else if (hasBaraj && t.rank === 2 && t.total >= 3) {
                        kTxt = `🥈 ${icon} ${sName} 2.`;
                        kBg = '#e0f2fe';
                        kFg = '#0369a1';
                    } else if (hasBaraj && t.rank === 3 && t.total >= 3) {
                        kTxt = `🥉 ${icon} ${sName} 3.`;
                        kBg = '#ffedd5';
                        kFg = '#9a3412';
                    } else if (!hasBaraj && t.rank <= 3 && t.total >= 2) {
                        kTxt = `🎯 ${icon} ${sName} ${t.rank}.`;
                        kBg = '#fff7ed';
                        kFg = '#9a3412';
                    }
                    const kpW = Math.min(colKulvarW - 6 * scale, Math.max(54 * scale, (kTxt.length * 4.6 + 10) * scale));
                    const kpH = 13.5 * scale;
                    drawRoundedRect(ctx, kCenterX - kpW / 2, midY - kpH / 2, kpW, kpH, kpH / 2);
                    ctx.fillStyle = kBg;
                    ctx.fill();
                    ctx.fillStyle = kFg;
                    ctx.font = `700 ${Math.round(6.6 * scale)}px "Segoe UI", Arial, sans-serif`;
                    ctx.fillText(kTxt, kCenterX, midY);
                } else {
                    ctx.fillStyle = '#94a3b8';
                    ctx.font = `600 ${Math.round(7 * scale)}px "Segoe UI", Arial, sans-serif`;
                    ctx.fillText('—', kCenterX, midY);
                }

                ctx.textAlign = 'center';
                ctx.font = `bold ${Math.round(7.6 * scale)}px "Segoe UI", Arial, sans-serif`;
                examCols.forEach((_, i2) => {
                    const sc = st.scoresByExam[examOffset + i2];
                    const cx = m + colRankW + colNameW + colKulvarW + exStep * (i2 + 0.5);
                    ctx.fillStyle = sc === null ? '#94a3b8' : (sc >= 50 ? '#047857' : '#dc2626');
                    ctx.fillText(sc === null ? '—' : String(sc), cx, midY);
                });

                // Puan Farkı renkli hap rozet
                const diffX = m + colRankW + colNameW + colKulvarW + examsAreaW + colDiffW / 2;
                if (st.diffLast === null) {
                    ctx.fillStyle = '#94a3b8';
                    ctx.font = `600 ${Math.round(7.4 * scale)}px "Segoe UI", Arial, sans-serif`;
                    ctx.fillText('—', diffX, midY);
                } else {
                    const pillW = 40 * scale;
                    const pillH = 13.5 * scale;
                    const pBg = st.diffLast > 0 ? '#dcfce7' : (st.diffLast < 0 ? '#ffe4e6' : '#f1f5f9');
                    const pFg = st.diffLast > 0 ? '#15803d' : (st.diffLast < 0 ? '#be123c' : '#475569');
                    const pTxt = st.diffLast > 0 ? `▲ +${st.diffLast}` : (st.diffLast < 0 ? `▼ ${st.diffLast}` : '= 0');
                    drawRoundedRect(ctx, diffX - pillW / 2, midY - pillH / 2, pillW, pillH, pillH / 2);
                    ctx.fillStyle = pBg;
                    ctx.fill();
                    ctx.fillStyle = pFg;
                    ctx.font = `800 ${Math.round(7 * scale)}px "Segoe UI", Arial, sans-serif`;
                    ctx.fillText(pTxt, diffX, midY);
                }

                const passX = m + colRankW + colNameW + colKulvarW + examsAreaW + colDiffW + colPassedW / 2;
                ctx.font = `700 ${Math.round(7.1 * scale)}px "Segoe UI", Arial, sans-serif`;
                if (st.lastRec) {
                    const isAll = st.lastRec.totalCourses > 0 && st.lastRec.passedCount === st.lastRec.totalCourses;
                    const txt = st.prevRec
                        ? `${st.prevRec.passedCount}/${st.prevRec.totalCourses}→${st.lastRec.passedCount}/${st.lastRec.totalCourses}${isAll ? ' ★' : ''}`
                        : `${st.lastRec.passedCount}/${st.lastRec.totalCourses}${isAll ? ' ★' : ''}`;
                    ctx.fillStyle = isAll ? '#b45309' : '#334155';
                    ctx.fillText(txt, passX, midY);
                } else {
                    ctx.fillStyle = '#94a3b8';
                    ctx.fillText('—', passX, midY);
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
        const lastEx = model.examStats[model.examStats.length - 1];
        const reportDate = (lastEx && lastEx.fullDate) || new Date().toLocaleDateString('tr-TR');
        const starsCount = model.students.filter(s => s.lastTier?.isStars).length;
        const upPct = model.comparableCount > 0 ? Math.round((model.upCount / model.comparableCount) * 100) : 0;

        // Kurumsal Excel Stil Paleti (xlsx-js-style)
        const thinBorder = {
            top: { style: 'thin', color: { rgb: 'CBD5E1' } },
            bottom: { style: 'thin', color: { rgb: 'CBD5E1' } },
            left: { style: 'thin', color: { rgb: 'CBD5E1' } },
            right: { style: 'thin', color: { rgb: 'CBD5E1' } }
        };
        const stBanner = {
            font: { name: 'Segoe UI', sz: 13, bold: true, color: { rgb: 'FFFFFF' } },
            fill: { fgColor: { rgb: '0F2942' } },
            alignment: { horizontal: 'left', vertical: 'center' }
        };
        const stSub = {
            font: { name: 'Segoe UI', sz: 9.5, bold: true, color: { rgb: '92400E' } },
            fill: { fgColor: { rgb: 'FEF3C7' } },
            alignment: { horizontal: 'left', vertical: 'center' },
            border: { bottom: { style: 'medium', color: { rgb: 'D4A238' } } }
        };
        const stHeader = {
            font: { name: 'Segoe UI', sz: 10, bold: true, color: { rgb: 'FFFFFF' } },
            fill: { fgColor: { rgb: '14304A' } },
            alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
            border: thinBorder
        };

        const wb = XLSX.utils.book_new();

        // ==================== SAYFA 1: GELİŞİM KIYASLAMA ====================
        const header1 = [
            '#',
            'Öğrenci Adı Soyadı',
            'Güncel Kulvar / Derece',
            ...model.examStats.map(e => e.fullDate ? `${e.shortName}\n${e.fullDate}` : e.shortName),
            'Puan Farkı',
            'Geçilen Ders',
            'Kazanılan Kredi',
            'Durum'
        ];
        const colCount1 = header1.length;
        const bannerTitle = `${dormTitle ? dormTitle + ' — ' : ''}SINIF GELİŞİM VE SINAV KIYASLAMA RAPORU`;
        const subLine = `Tarih: ${reportDate}   •   ${model.examStats.length} Deneme   •   ${rows.length} Öğrenci   •   Sınıf Ort: ${fmtDec(model.firstExamAvg)} → ${fmtDec(model.lastExamAvg)}   •   Yükselen: ${model.upCount}/${model.comparableCount} (%${upPct})   •   ⭐ Yıldızlar: ${starsCount}`;

        const aoa1 = [
            [bannerTitle, ...new Array(colCount1 - 1).fill('')],
            [subLine, ...new Array(colCount1 - 1).fill('')],
            new Array(colCount1).fill(''),
            header1
        ];

        rows.forEach((st, i) => {
            const passedStr = st.lastRec
                ? (st.prevRec ? `${st.prevRec.passedCount}/${st.prevRec.totalCourses} → ${st.lastRec.passedCount}/${st.lastRec.totalCourses}` : `${st.lastRec.passedCount}/${st.lastRec.totalCourses}`)
                : '—';
            const creditStr = st.lastRec
                ? `${st.lastRec.earnedCredits || 0} / ${st.lastRec.totalCredits || 0}`
                : '—';
            const statusStr = st.lastTier?.isStars
                ? '⭐ Yıldızlar (%100)'
                : (st.crossedPass
                    ? '🎯 50+ Barajını Aştı'
                    : (st.diffLast > 0 ? '▲ Yükselişte' : (st.diffLast < 0 ? '▼ Dalgalanma' : (st.diffLast === 0 ? '= Sabit' : 'İlk Sınav'))));
            aoa1.push([
                i + 1,
                st.studentName,
                formatTierShort(st.lastTier),
                ...st.scoresByExam.map(sc => sc === null ? '—' : sc),
                st.diffLast === null ? '—' : (st.diffLast > 0 ? `+${st.diffLast}` : st.diffLast),
                passedStr,
                creditStr,
                statusStr
            ]);
        });

        const ws1 = XLSX.utils.aoa_to_sheet(aoa1);
        ws1['!merges'] = [
            { s: { r: 0, c: 0 }, e: { r: 0, c: colCount1 - 1 } },
            { s: { r: 1, c: 0 }, e: { r: 1, c: colCount1 - 1 } }
        ];
        ws1['!rows'] = [
            { hpt: 28 },
            { hpt: 20 },
            { hpt: 6 },
            { hpt: 30 },
            ...rows.map(() => ({ hpt: 21 }))
        ];
        ws1['!cols'] = [
            { wch: 5 },
            { wch: 26 },
            { wch: 25 },
            ...model.examStats.map(() => ({ wch: 14 })),
            { wch: 12 },
            { wch: 15 },
            { wch: 14 },
            { wch: 20 }
        ];

        // Stil uygula (Sayfa 1)
        for (let c = 0; c < colCount1; c++) {
            const bRef = XLSX.utils.encode_cell({ r: 0, c });
            const sRef = XLSX.utils.encode_cell({ r: 1, c });
            const hRef = XLSX.utils.encode_cell({ r: 3, c });
            if (ws1[bRef]) ws1[bRef].s = stBanner;
            if (ws1[sRef]) ws1[sRef].s = stSub;
            if (ws1[hRef]) ws1[hRef].s = stHeader;
        }

        const examStartCol = 3;
        const examEndCol = examStartCol + model.examStats.length - 1;
        const diffCol = examEndCol + 1;
        const passCol = diffCol + 1;
        const credCol = passCol + 1;
        const statCol = credCol + 1;

        rows.forEach((st, idx) => {
            const r = 4 + idx;
            const isStar = !!st.lastTier?.isStars;
            const isFirst = !isStar && st.lastTier?.rank === 1 && st.lastTier?.total >= 2;
            const rowBg = isStar ? 'FFFBEB' : (isFirst ? 'FEFCE8' : (idx % 2 === 0 ? 'FFFFFF' : 'F8FAFC'));

            for (let c = 0; c < colCount1; c++) {
                const ref = XLSX.utils.encode_cell({ r, c });
                if (!ws1[ref]) continue;
                let style = {
                    font: { name: 'Segoe UI', sz: 10, color: { rgb: '0F172A' } },
                    fill: { fgColor: { rgb: rowBg } },
                    alignment: { horizontal: c === 1 ? 'left' : 'center', vertical: 'center' },
                    border: thinBorder
                };
                if (c === 0) {
                    style.font = { name: 'Segoe UI', sz: 9.5, bold: true, color: { rgb: '475569' } };
                } else if (c === 1) {
                    style.font = { name: 'Segoe UI', sz: 10, bold: true, color: { rgb: '0F172A' } };
                } else if (c === 2) {
                    if (isStar || isFirst) {
                        style.font = { name: 'Segoe UI', sz: 9.5, bold: true, color: { rgb: '92400E' } };
                        style.fill = { fgColor: { rgb: 'FEF3C7' } };
                    } else if (st.lastTier && st.lastTier.rank <= 3 && st.lastTier.total >= 3) {
                        style.font = { name: 'Segoe UI', sz: 9.5, bold: true, color: { rgb: '0369A1' } };
                        style.fill = { fgColor: { rgb: 'E0F2FE' } };
                    } else {
                        style.font = { name: 'Segoe UI', sz: 9.5, color: { rgb: '334155' } };
                    }
                } else if (c >= examStartCol && c <= examEndCol) {
                    const sc = st.scoresByExam[c - examStartCol];
                    if (sc === null) {
                        style.font = { name: 'Segoe UI', sz: 10, color: { rgb: '94A3B8' } };
                    } else {
                        style.font = { name: 'Segoe UI', sz: 10, bold: true, color: { rgb: sc >= 50 ? '047857' : 'DC2626' } };
                    }
                } else if (c === diffCol) {
                    if (st.diffLast !== null && st.diffLast > 0) {
                        style.font = { name: 'Segoe UI', sz: 10, bold: true, color: { rgb: '15803D' } };
                        style.fill = { fgColor: { rgb: 'DCFCE7' } };
                    } else if (st.diffLast !== null && st.diffLast < 0) {
                        style.font = { name: 'Segoe UI', sz: 10, bold: true, color: { rgb: 'BE123C' } };
                        style.fill = { fgColor: { rgb: 'FFE4E6' } };
                    } else {
                        style.font = { name: 'Segoe UI', sz: 10, color: { rgb: '64748B' } };
                    }
                } else if (c === statCol) {
                    if (isStar) {
                        style.font = { name: 'Segoe UI', sz: 9.5, bold: true, color: { rgb: '92400E' } };
                    } else if (st.crossedPass || (st.diffLast !== null && st.diffLast > 0)) {
                        style.font = { name: 'Segoe UI', sz: 9.5, bold: true, color: { rgb: '047857' } };
                    } else if (st.diffLast !== null && st.diffLast < 0) {
                        style.font = { name: 'Segoe UI', sz: 9.5, bold: true, color: { rgb: 'C2410C' } };
                    }
                }
                ws1[ref].s = style;
            }
        });
        ws1['!autofilter'] = { ref: `A4:${XLSX.utils.encode_col(colCount1 - 1)}${4 + rows.length}` };
        XLSX.utils.book_append_sheet(wb, ws1, 'Gelisim_Kiyaslama');

        // ==================== SAYFA 2: KULVAR ÖZETİ (SON DENEME) ====================
        const kulvarMap = new Map();
        rows.forEach(st => {
            if (!st.lastTier) return;
            const t = st.lastTier;
            const kKey = t.isStars ? 'stars' : `${t.tierLabel}|${t.creditRange}`;
            if (!kulvarMap.has(kKey)) {
                kulvarMap.set(kKey, {
                    isStars: t.isStars,
                    icon: t.badgeIcon || (t.isStars ? '⭐' : '🏆'),
                    label: t.tierLabel,
                    creditRange: t.creditRange || '',
                    students: []
                });
            }
            kulvarMap.get(kKey).students.push(st);
        });
        const kulvarList = Array.from(kulvarMap.values());
        const aoaK = [
            [`${dormTitle ? dormTitle + ' — ' : ''}KULVAR & DERECE ÖZETİ (${reportDate})`, '', '', '', ''],
            ['', '', '', '', ''],
            ['Kulvar Adı', 'Kredi Aralığı', 'Öğrenci Sayısı', 'Kulvar Ortalaması', 'İlk 3 / Öne Çıkanlar']
        ];
        kulvarList.forEach(k => {
            const sortedSt = [...k.students].sort((a, b) => (a.lastTier?.rank || 999) - (b.lastTier?.rank || 999));
            const avgK = sortedSt.length > 0 ? Number((sortedSt.reduce((s, x) => s + x.lastScore, 0) / sortedSt.length).toFixed(1)) : 0;
            const top3 = k.isStars
                ? sortedSt.slice(0, 5).map(x => `${x.studentName} (${x.lastScore})`).join(', ')
                : sortedSt.slice(0, 3).map((x, idx) => {
                    const m = (x.lastScore || 0) >= 50 ? (idx === 0 ? '🥇' : (idx === 1 ? '🥈' : '🥉')) : `🎯 ${idx + 1}.`;
                    return `${m} ${x.studentName} (${x.lastScore})`;
                }).join(' • ');
            aoaK.push([`${k.icon} ${k.label}`, k.creditRange || '—', sortedSt.length, avgK, top3 || '—']);
        });
        const wsK = XLSX.utils.aoa_to_sheet(aoaK);
        wsK['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 4 } }];
        wsK['!rows'] = [{ hpt: 26 }, { hpt: 6 }, { hpt: 24 }, ...kulvarList.map(() => ({ hpt: 22 }))];
        wsK['!cols'] = [{ wch: 24 }, { wch: 18 }, { wch: 15 }, { wch: 18 }, { wch: 56 }];
        for (let c = 0; c < 5; c++) {
            if (wsK[XLSX.utils.encode_cell({ r: 0, c })]) wsK[XLSX.utils.encode_cell({ r: 0, c })].s = stBanner;
            if (wsK[XLSX.utils.encode_cell({ r: 2, c })]) wsK[XLSX.utils.encode_cell({ r: 2, c })].s = stHeader;
        }
        kulvarList.forEach((k, idx) => {
            const r = 3 + idx;
            const bg = k.isStars ? 'FFFBEB' : (idx % 2 === 0 ? 'FFFFFF' : 'F8FAFC');
            for (let c = 0; c < 5; c++) {
                const ref = XLSX.utils.encode_cell({ r, c });
                if (!wsK[ref]) continue;
                wsK[ref].s = {
                    font: { name: 'Segoe UI', sz: 10, bold: c === 0 || c === 3, color: { rgb: k.isStars && c === 0 ? '92400E' : '0F172A' } },
                    fill: { fgColor: { rgb: bg } },
                    alignment: { horizontal: (c === 0 || c === 4) ? 'left' : 'center', vertical: 'center', wrapText: c === 4 },
                    border: thinBorder
                };
            }
        });
        XLSX.utils.book_append_sheet(wb, wsK, 'Kulvar_Ozeti');

        // ==================== SAYFA 3: SINAV ÖZETLERİ ====================
        const aoa2 = [
            [`${dormTitle ? dormTitle + ' — ' : ''}DENEME SINAVLARI GENEL ÖZETİ`, '', '', '', ''],
            ['', '', '', '', ''],
            ['Deneme Adı', 'Sınav Tarihi', 'Katılımcı', 'Sınıf Ortalaması', '50+ Başarı Oranı (%)']
        ];
        model.examStats.forEach(e => {
            aoa2.push([e.shortName, e.fullDate || e.dateStr || '—', e.count, Number(e.avg.toFixed(1)), Number(e.passRate.toFixed(1))]);
        });
        const ws2 = XLSX.utils.aoa_to_sheet(aoa2);
        ws2['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 4 } }];
        ws2['!rows'] = [{ hpt: 26 }, { hpt: 6 }, { hpt: 24 }, ...model.examStats.map(() => ({ hpt: 21 }))];
        ws2['!cols'] = [{ wch: 24 }, { wch: 16 }, { wch: 13 }, { wch: 18 }, { wch: 22 }];
        for (let c = 0; c < 5; c++) {
            if (ws2[XLSX.utils.encode_cell({ r: 0, c })]) ws2[XLSX.utils.encode_cell({ r: 0, c })].s = stBanner;
            if (ws2[XLSX.utils.encode_cell({ r: 2, c })]) ws2[XLSX.utils.encode_cell({ r: 2, c })].s = stHeader;
        }
        model.examStats.forEach((_, idx) => {
            const r = 3 + idx;
            const bg = idx % 2 === 0 ? 'FFFFFF' : 'F8FAFC';
            for (let c = 0; c < 5; c++) {
                const ref = XLSX.utils.encode_cell({ r, c });
                if (!ws2[ref]) continue;
                ws2[ref].s = {
                    font: { name: 'Segoe UI', sz: 10, bold: c === 0 || c === 3, color: { rgb: '0F172A' } },
                    fill: { fgColor: { rgb: bg } },
                    alignment: { horizontal: c === 0 ? 'left' : 'center', vertical: 'center' },
                    border: thinBorder
                };
            }
        });
        XLSX.utils.book_append_sheet(wb, ws2, 'Sinav_Ozetleri');

        const outBuf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
        const blob = new Blob([outBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        const outName = `${dormTitle ? dormTitle + ' - ' : ''}Sinif Gelisim Kiyaslama.xlsx`.replace(/[\\/:*?"<>|]/g, '');

        const bridge = getBridge();
        if (bridge?.presentExportOutput) {
            bridge.presentExportOutput({
                title: `Sınıf Gelişim Excel Raporu (${rows.length} Öğrenci)`,
                files: [{ name: outName, blob, mime: blob.type }],
                toastMessage: 'Kurumsal tasarımlı Sınıf Gelişim Excel Raporu indirildi!'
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

        document.getElementById('btn-prog-export-all-cards')?.addEventListener('click', exportAllStudentProgressPDFs);
        document.getElementById('btn-prog-export-pdf')?.addEventListener('click', exportClassProgressPDF);
        document.getElementById('btn-prog-export-xlsx')?.addEventListener('click', exportClassProgressExcel);

        pEls.fileInput?.addEventListener('change', (e) => {
            if (e.target.files?.length) importExamFilesToArchive(e.target.files);
            e.target.value = '';
        });

        // Drag & drop (yalnızca tek kök kapsayıcıda dinle — iç dropzone'dan yukarı kabarcıklanıp çift yükleme yapmasın)
        const dropHost = pEls.section || pEls.dropzone;
        if (dropHost) {
            dropHost.addEventListener('dragover', (e) => {
                if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
            });
            dropHost.addEventListener('drop', (e) => {
                const files = Array.from(e.dataTransfer?.files || []).filter(f => /\.(txt|json)$/i.test(f.name) || f.type === 'text/plain' || f.type === 'application/json');
                if (files.length > 0) {
                    e.preventDefault();
                    e.stopPropagation();
                    importExamFilesToArchive(files);
                }
            });
        }

        // Zaman çizelgesi işlemleri (Optik'te aç, toggle, taşı, adlandır, sil)
        pEls.examStrip?.addEventListener('click', (e) => {
            const openOmrBtn = e.target.closest('[data-prog-open-omr]');
            if (openOmrBtn) {
                const id = openOmrBtn.getAttribute('data-prog-open-omr');
                const ex = pState.exams.find(x => x.id === id);
                const bridge = getBridge();
                if (ex && bridge && typeof bridge.loadArchivedExamIntoOmr === 'function') {
                    bridge.loadArchivedExamIntoOmr(ex);
                }
                return;
            }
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
            const courseProg = buildStudentCourseProgression(st, activeExams);
            const mot = buildStudentMotivation(st, activeExams, courseProg);
            const txt = [
                `📈 *${st.studentName} — Açık Lise Gelişim Takibi*`,
                ...activeExams.map((ex, i) => {
                    const p = splitExamTitleAndDate(ex);
                    const lbl = p.date ? `${p.name} (${p.date})` : p.name;
                    return `• ${lbl}: *${st.scoresByExam[i] !== null ? st.scoresByExam[i] + ' Puan' : 'Katılmadı'}*`;
                }),
                st.diffLast !== null ? `\nSon Değişim: *${st.diffLast > 0 ? '▲ +' + st.diffLast : (st.diffLast < 0 ? '▼ ' + st.diffLast : 'Sabit')} Puan*` : '',
                st.lastTier ? `Kulvar: *${formatTierShort(st.lastTier, st.lastScore)}*` : '',
                `\n💬 ${mot.body}`,
                mot.smallGoalNote ? `\n${mot.smallGoalNote}` : ''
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

    function getExams() {
        if (!pState.initialized) init();
        return pState.exams || [];
    }

    function openExamInOmrById(examId, opts = {}) {
        if (!pState.initialized) init();
        const ex = (pState.exams || []).find(x => x.id === examId);
        const bridge = getBridge();
        if (ex && bridge && typeof bridge.loadArchivedExamIntoOmr === 'function') {
            return bridge.loadArchivedExamIntoOmr(ex, opts);
        }
        return false;
    }

    window.AOLProgress = {
        init,
        onTabActivated,
        saveCurrentOMRToArchive,
        getExams,
        openExamInOmrById
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
