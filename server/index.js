const express = require('express');
const cors = require('cors');
const MESSAGES = require('./messages');
const F = require('./features');
const { analyzeMessage, SUSPICIOUS, SCAM } = require('./ml/analyze');
const { loadLanguageModel } = require('./ml/text_score');

const app = express();
const PORT = process.env.PORT || 5001; // A tárhelyszolgáltató (pl. Render) a PORT változóban adja meg a portot

let scanHistory = [];

app.use(cors());
app.use(express.json());

console.log(`[Adatbázis] Betöltve ${F.HIGH_RISK_COUNTRY_CODES.length} db kockázatos országkód.`);

// ==========================================
// 1. TECHNIKAI URL MODUL (P1 - P7 pontoz, P8 - P11 csak jelzés és a háló bemenete)
// ==========================================
function evaluateUrlFeatures(url, t) {
    let flags = [];

    let raw_url_length = url.length;
    let P1 = F.normalize(raw_url_length, 20, 120) * 10;
    if (raw_url_length > 60) flags.push(t.urlLong(raw_url_length));

    let domain = F.extractDomain(url) || '';
    let P2 = F.normalize(domain.length, 5, 40) * 5;

    let raw_subdomain_count = F.countSubdomains(url);
    let P3 = F.normalize(raw_subdomain_count, 0, 4) * 15;
    if (raw_subdomain_count >= 2) flags.push(t.urlSubdomains(raw_subdomain_count));

    let raw_suspicious_keyword_count = F.countKeywords(url, F.DICTIONARIES.suspicious);
    let P4 = F.normalize(raw_suspicious_keyword_count, 0, 3) * 20;
    if (raw_suspicious_keyword_count > 0 && !F.isTrustedSite(url)) flags.push(t.urlKeywords(raw_suspicious_keyword_count));

    let norm_ip = F.isIpAddress(domain) ? 1.0 : 0.0;
    let P5 = norm_ip * 25;
    if (norm_ip === 1.0) flags.push(t.urlIp);

    let raw_special_char_count = F.countSpecialCharacters(url);
    let P6 = F.normalize(raw_special_char_count, 0, 5) * 10;
    if (raw_special_char_count > 3) flags.push(t.urlSpecialChars(raw_special_char_count));

    let norm_https = F.hasHttps(url) ? 0.0 : 1.0;
    let P7 = norm_https * 15;
    // Csak a kiírt http:// esetén jelezzük: ha valaki ennyit ír be, hogy google.com, abból nem tudjuk
    if (/^http:\/\//i.test(url)) flags.push(t.urlNoHttps);

    // P8 - P11: pontot nem adnak, így a szabályalapú pontszám változatlan
    if (F.isShortenedUrl(url)) flags.push(t.urlShortener);
    if (F.hasSuspiciousTld(url)) flags.push(t.urlSuspiciousTld);
    const digit_ratio = F.countDigitRatio(url);
    if (digit_ratio > 0.2) flags.push(t.urlDigits(Math.round(digit_ratio * 100)));
    const path_depth = F.countPathDepth(url);
    if (path_depth > 4) flags.push(t.urlPathDepth(path_depth));

    const score = P1 + P2 + P3 + P4 + P5 + P6 + P7;
    return { score: Number(score.toFixed(2)), flags };
}

// ==========================================
// 2. TELEFONSZÁM MODUL (PH1 - PH6)
// ==========================================
function evaluatePhoneFeatures(phoneStr, t) {
    let flags = [];
    const raw = phoneStr.trim();
    
    const normalizedPhone = raw.replace(/[\s\-\(\)\.]/g, '');
    const digitsOnly = raw.replace(/\D/g, '');

    let matchedCountry = F.HIGH_RISK_COUNTRY_CODES
        .sort((a, b) => b.code.length - a.code.length)
        .find(item => normalizedPhone.startsWith(item.code));

    let norm_PH1 = matchedCountry ? 1.0 : 0.0;
    let PH1 = norm_PH1 * 30;
    if (norm_PH1 === 1.0) {
        flags.push(t.phoneHighRiskZone(matchedCountry.code, matchedCountry.country));
        flags.push(t.phoneXaiReason(matchedCountry.reason));
    }

    let isPremium = F.PREMIUM_RATE_PREFIXES.some(prefix => normalizedPhone.startsWith(prefix) || digitsOnly.startsWith(prefix.replace(/\D/g, '')));
    let norm_PH2 = isPremium ? 1.0 : 0.0;
    let PH2 = norm_PH2 * 25;
    if (norm_PH2 === 1.0) flags.push(t.phonePremium);

    let norm_PH3 = normalizedPhone.startsWith('+') ? 0.0 : 1.0;
    let PH3 = norm_PH3 * 10;
    if (norm_PH3 === 1.0) flags.push(t.phoneNoPlus);

    let lenDiff = 0;
    if (digitsOnly.length < 9) lenDiff = 9 - digitsOnly.length;
    else if (digitsOnly.length > 12) lenDiff = digitsOnly.length - 12;
    let PH4 = F.normalize(lenDiff, 0, 4) * 15;
    if (lenDiff > 0) flags.push(t.phoneLengthDiff(digitsOnly.length));

    let repeatCount = F.countRepeatedPatterns(digitsOnly);
    let PH5 = F.normalize(repeatCount, 0, 3) * 10;
    if (repeatCount > 0) flags.push(t.phoneSyntheticPattern(repeatCount));

    const specialChars = (raw.match(/[^0-9+\s\-()]/g) || []).length;
    let PH6 = F.normalize(specialChars, 0, 3) * 10;
    if (specialChars > 0) flags.push(t.phoneNonNumeric(specialChars));

    const totalScore = PH1 + PH2 + PH3 + PH4 + PH5 + PH6;
    return {
        score: Number(Math.min(totalScore, 100).toFixed(2)),
        flags: flags.length > 0 ? flags : [t.phoneClean],
        breakdown: {
            phone_score: Number(totalScore.toFixed(2))
        }
    };
}

// ==========================================
// 3. SZÖVEG ELEMZŐ MODUL (T1 - T9 pontoz, T10 - T12 csak jelzés és a háló bemenete)
// ==========================================
function evaluateTextFeatures(text, t) {
    let flags = [];
    let embeddedUrlScore = 0.0;

    let T1 = F.normalize(text.length, 50, 300) * 5;

    let urgency_count = F.countKeywords(text, F.DICTIONARIES.suspicious);
    let T2 = F.normalize(urgency_count, 0, 3) * 15;
    if (urgency_count > 0) flags.push(t.textUrgent(urgency_count));

    let fear_count = F.countKeywords(text, F.DICTIONARIES.fear);
    let T3 = F.normalize(fear_count, 0, 3) * 15;
    if (fear_count > 0) flags.push(t.textFear(fear_count));

    let authority_count = F.countKeywords(text, F.DICTIONARIES.authority);
    let T4 = F.normalize(authority_count, 0, 3) * 10;
    if (authority_count > 0) flags.push(t.textAuthority(authority_count));

    let financial_count = F.countKeywords(text, F.DICTIONARIES.financial);
    let T5 = F.normalize(financial_count, 0, 3) * 15;
    if (financial_count > 0) flags.push(t.textFinancial(financial_count));

    let call_to_action_count = F.countKeywords(text, F.CTA_PHRASES);
    let T6 = F.normalize(call_to_action_count, 0, 2) * 10;
    if (call_to_action_count > 0) flags.push(t.textCta(call_to_action_count));

    let personal_info_count = F.countKeywords(text, F.DICTIONARIES.personal_info);
    let T7 = F.normalize(personal_info_count, 0, 3) * 20;
    if (personal_info_count > 0) flags.push(t.textPersonalInfo(personal_info_count));

    let uppercase_ratio = F.countUppercaseRatio(text);
    let T8 = F.normalize(uppercase_ratio, 0.0, 0.4) * 5;
    if (uppercase_ratio > 0.2) flags.push(t.textUppercase(Math.round(uppercase_ratio * 100)));

    // T10 - T11: pontot nem adnak (a T12 telefonszámot lentebb külön modul vizsgálja)
    const exclamation_count = F.countExclamations(text);
    if (exclamation_count >= 3) flags.push(t.textExclamations(exclamation_count));
    if (F.hasMoneyAmount(text)) flags.push(t.textMoney);

    // Beágyazott linkek vizsgálata
    let urls = F.extractURLs(text);
    let T9 = 0.0;
    if (urls.length > 0) {
        T9 = 5.0;
        flags.push(t.textEmbeddedUrls(urls.length));
        urls.forEach(u => {
            const urlEval = evaluateUrlFeatures(u, t);
            embeddedUrlScore = Math.max(embeddedUrlScore, urlEval.score);
            flags.push(t.textLinkCheck(u, urlEval.flags.join(', ')));
        });
    }

    // Beágyazott telefonszámok vizsgálata
    let embeddedPhoneScore = 0.0;
    let phones = F.extractPhoneNumbers(text);
    if (phones && phones.length > 0) {
        phones.forEach(p => {
            const phoneEval = evaluatePhoneFeatures(p, t);
            if (phoneEval && typeof phoneEval.score === 'number' && phoneEval.score > 0) {
                embeddedPhoneScore = Math.max(embeddedPhoneScore, phoneEval.score);
                if (Array.isArray(phoneEval.flags)) {
                    flags.push(t.textPhoneCheck(p, phoneEval.flags.join(', ')));
                }
            }
        });
    }

    let pureText = T1 + T2 + T3 + T4 + T5 + T6 + T7 + T8 + T9;
    let finalScore = pureText;
    if (embeddedUrlScore > 0) {
        finalScore = Math.max(finalScore, embeddedUrlScore) + (pureText * 0.5);
    }
    if (embeddedPhoneScore > 0) {
        finalScore = Math.max(finalScore, embeddedPhoneScore) + (pureText * 0.5);
    }
    finalScore = Math.min(100, Math.max(pureText, finalScore));

    return {
        totalScore: Number(finalScore.toFixed(2)),
        pureTextScore: Number(pureText.toFixed(2)),
        embeddedUrlScore: Number(embeddedUrlScore.toFixed(2)),
        embeddedPhoneScore: Number(embeddedPhoneScore.toFixed(2)),
        flags
    };
}

// ==========================================
// 4. E-MAIL ELEMZŐ MODUL
// ==========================================
function evaluateEmailFeatures(rawEmail, t) {
    let flags = [];
    let senderScore = 0.0;

    const fromMatch = rawEmail.match(/from:\s*([^\r\n]+)/i);
    if (fromMatch) {
        const fromHeader = fromMatch[1].trim();
        flags.push(t.emailSenderIdentified(fromHeader));

        if (fromHeader.toLowerCase().includes("paypai") || fromHeader.includes("@paypaI")) {
            senderScore += 35.0;
            flags.push(t.emailTyposquatting);
        }
        if (fromHeader.includes("verify") || fromHeader.includes("security-update")) {
            senderScore += 15.0;
            flags.push(t.emailSuspiciousDomain);
        }
    }

    const subjectMatch = rawEmail.match(/subject:\s*([^\r\n]+)/i);
    let subjectScore = 0.0;
    if (subjectMatch) {
        const subject = subjectMatch[1].trim();
        flags.push(t.emailSubjectAnalyzed(subject));
        if (subject.includes("!") || subject.toUpperCase() === subject) {
            subjectScore += 10.0;
            flags.push(t.emailUrgentSubject);
        }
    }

    const textEval = evaluateTextFeatures(rawEmail, t);
    flags.push(...textEval.flags);

    const baseTextScore = textEval.pureTextScore || 0;
    let totalScore = Math.max(
        baseTextScore + senderScore + subjectScore,
        textEval.embeddedUrlScore,
        textEval.embeddedPhoneScore
    );
    totalScore = Math.min(totalScore, 100);

    return {
        score: Number(totalScore.toFixed(2)),
        flags,
        breakdown: {
            text_score: Number(baseTextScore.toFixed(2)),
            phone_score: Number(textEval.embeddedPhoneScore.toFixed(2)),
            url_score: Number(textEval.embeddedUrlScore.toFixed(2)),
            sender_score: Number(senderScore.toFixed(2))
        }
    };
}

// ==========================================
// A FŐ ALGORITMUS: a pontot a tanított modellek adják (ml/analyze.js), az indoklást a fenti szabályok
// ==========================================

// A telefonszámot szabályok pontozzák, a régi 30 / 70-es határokkal. Ez átteszi az új 40 / 80-as skálára.
function phoneRisk(score) {
    if (score < 30) return score * SUSPICIOUS / 30;
    if (score <= 70) return SUSPICIOUS + (score - 30);
    return SCAM + (score - 70) * (100 - SCAM) / 30;
}

// Mit mondanak a modellek? Ez kerül az indoklás elejére.
function modelFlags({ text, links, dangerousLink }, t) {
    const flags = [];
    if (text !== null && text >= 0.5) flags.push(t.aiText(Math.round(text * 100)));
    links.filter(({ score }) => score >= 0.5).forEach(({ link, score }) => flags.push(t.aiLink(link, Math.round(score * 100))));
    links.filter(({ trusted }) => trusted).forEach(({ link }) => flags.push(t.aiTrustedLink(link)));
    if (dangerousLink && text !== null && text < 0.5) flags.push(t.aiDangerousLink);
    return flags;
}

const points = (probability) => Number((100 * probability).toFixed(2));

async function PhishingAnalyser(target_data, lang = 'hu') {
    const cleanLang = (lang && typeof lang === 'string') ? lang.toLowerCase().slice(0, 2) : 'hu';
    const selectedLang = ['hu', 'en', 'ro'].includes(cleanLang) ? cleanLang : 'hu';
    const t = MESSAGES[selectedLang];

    const cleanInput = target_data.trim();
    let risk_score, detectedType, flags, breakdown;

    if (F.isPhoneNumber(cleanInput)) {
        const phone = evaluatePhoneFeatures(cleanInput, t);
        detectedType = t.typePhone;
        risk_score = phoneRisk(phone.score);
        flags = phone.flags;
        breakdown = { phone_score: Number(risk_score.toFixed(2)) };
    } else if (F.isURL(cleanInput)) {
        const result = await analyzeMessage(cleanInput, 'link');
        detectedType = t.typeUrl;
        risk_score = result.risk;
        flags = [...modelFlags(result, t), ...evaluateUrlFeatures(cleanInput, t).flags];
        breakdown = { url_score: points(result.worstLink.score) };
    } else {
        // Amíg nincs típusválasztó a felületen, minden szöveget emailként pontozunk
        const result = await analyzeMessage(cleanInput, 'email');
        const isEmail = F.isEmailFormat(cleanInput);
        const rules = isEmail ? evaluateEmailFeatures(cleanInput, t) : evaluateTextFeatures(cleanInput, t);
        const phone = phoneRisk(isEmail ? rules.breakdown.phone_score : rules.embeddedPhoneScore);
        detectedType = isEmail ? t.typeEmail : t.typeText;
        risk_score = Math.max(result.risk, phone);
        // hamisított feladó (paypaI): az ilyen levél soha nem lehet biztonságos
        if (isEmail && rules.breakdown.sender_score >= 35) risk_score = Math.max(risk_score, SUSPICIOUS);
        flags = [...modelFlags(result, t), ...rules.flags];
        breakdown = {
            text_score: points(result.text),
            url_score: points(result.worstLink?.score ?? 0),
            phone_score: Number(phone.toFixed(2))
        };
    }

    risk_score = Number(Math.min(risk_score, 100).toFixed(2));
    let verdict = t.verdictSafe;
    if (risk_score > SCAM) verdict = t.verdictPhishing;
    else if (risk_score >= SUSPICIOUS) verdict = t.verdictSuspicious;

    return {
        target_data: cleanInput,
        type: detectedType,
        risk_score,
        verdict,
        flags: flags.length > 0 ? flags : [t.cleanIndicators],
        breakdown
    };
}

// REST API VÉGPONTOK
app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', message: 'Phishing Analyser API szerver fut!' });
});

app.get('/api/history', (_req, res) => {
    res.json(scanHistory);
});

app.delete('/api/history', (_req, res) => {
    scanHistory = [];
    return res.json({ message: 'Az előzmények sikeresen törölve lettek.' });
});

app.delete('/api/history/:id', (req, res) => {
    const idToDelete = Number(req.params.id);
    scanHistory = scanHistory.filter(item => item.id !== idToDelete);
    return res.json({ message: 'A rekord sikeresen törölve lett.' });
});

app.post('/api/analyze', async (req, res) => {
    try {
        const { targetData, lang } = req.body;
        console.log(`[Elemzés kérés] Nyelv érkezett: "${lang}", Cél adat: "${targetData?.slice(0, 30)}..."`);

        if (!targetData || !targetData.trim()) {
            return res.status(400).json({ error: 'Kérlek adj meg bemeneti adatot!' });
        }
        console.log(`[Elemzés] Cél adat: "${targetData.trim()}"`);
        const result = await PhishingAnalyser(targetData, lang);

        const historyItem = {
            id: Date.now(),
            timestamp: new Date().toLocaleTimeString('hu-HU', { hour: '2-digit', minute: '2-digit' }),
            target_data: targetData.trim(),
            type: result.type,
            risk_score: result.risk_score,
            verdict: result.verdict
        };
        scanHistory.unshift(historyItem);

        return res.json(result);
    } catch (err) {
        console.error('[Elemzési Hiba]', err);
        return res.status(500).json({ error: 'Hiba történt az elemzés során.', details: err.message });
    }
});

// Helyi futtatáskor (node index.js) elindítjuk a szervert.
// Vercelen az exportált app-ot a platform futtatja szerverless függvényként.
if (require.main === module) app.listen(PORT, () => {
    console.log(`Backend szerver fut a http://localhost:${PORT} cimen [HU, EN, RO támogatással]`);
    // A nyelvi modellt már induláskor megnyitjuk, hogy az első elemzés se legyen lassú
    loadLanguageModel().then(() => console.log('[AI] A nyelvi modell betöltve.'), err => console.error('[AI] A nyelvi modell nem nyílt meg:', err.message));
});

module.exports = app;
// A tanító adatok előkészítése (1.2) is ezeket használja
module.exports.PhishingAnalyser = PhishingAnalyser;
module.exports.evaluateUrlFeatures = evaluateUrlFeatures;
module.exports.evaluateTextFeatures = evaluateTextFeatures;