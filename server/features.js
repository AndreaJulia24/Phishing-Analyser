// Feature-ök számítása: ugyanezt használja a szerver és a háló tanítása is.
const path = require('path');
const fs = require('fs');

// Növelni kell, ha bármelyik feature vagy szótár változik, és utána újra kell tanítani a hálót.
const FEATURE_VERSION = 3;

// ==========================================
// KÜLSŐ JSON ADATOK BETÖLTÉSE
// ==========================================

let HIGH_RISK_COUNTRY_CODES = [];
const phoneDataPath = path.join(__dirname, 'data', 'phone_fraud.json');
try {
    HIGH_RISK_COUNTRY_CODES = JSON.parse(fs.readFileSync(phoneDataPath, 'utf-8'));
} catch (err) {
    console.error('[Adatbázis] Hiba a telefonszám adatbázis betöltésekor:', err.message);
}

const PREMIUM_RATE_PREFIXES = ["0900", "0903", "089", "+40900", "+3690"];

// A T6 (cselekvésre felszólítás) kifejezései
const CTA_PHRASES = ["click the link", "click here", "verify your account", "restore access"];

// P8: ismert linkrövidítők
const URL_SHORTENERS = ["bit.ly", "tinyurl.com", "t.co", "goo.gl", "ow.ly", "is.gd", "buff.ly",
                        "rebrand.ly", "cutt.ly", "shorturl.at", "rb.gy", "tiny.cc", "s.id", "v.gd"];

// P9: csalásoknál gyakran használt, olcsó vagy ingyenes domain végződések
const SUSPICIOUS_TLDS = ["xyz", "top", "tk", "ml", "ga", "cf", "gq", "club", "icu", "buzz", "click",
                         "link", "work", "rest", "cam", "monster", "live", "online", "site", "shop", "vip"];

let DICTIONARIES = {
    suspicious: [],
    fear: [],
    authority: [],
    financial: [],
    personal_info: []
};

const dictPath = path.join(__dirname, 'data', 'suspicious_keywords.json');
try {
    DICTIONARIES = JSON.parse(fs.readFileSync(dictPath, 'utf-8'));
} catch (err) {
    console.error('[Adatbázis] Hiba a suspicious_keywords.json betöltésekor:', err.message);
}

// P12: a 100 000 leglátogatottabb weboldal (Tranco lista, scripts/build_known_domains.js készíti)
let KNOWN_DOMAINS = new Set();
try {
    KNOWN_DOMAINS = new Set(fs.readFileSync(path.join(__dirname, 'data', 'known_domains.txt'), 'utf-8')
        .split(/\r?\n/).filter(Boolean));
} catch (err) {
    console.error('[Adatbázis] Hiba a known_domains.txt betöltésekor:', err.message);
}

// ==========================================
// SEGÉDFÜGGVÉNYEK & NORMALIZÁLÁS
// ==========================================

function normalize(x, x_min, x_max) {
    if (x <= x_min) return 0.0;
    if (x >= x_max) return 1.0;
    return (x - x_min) / (x_max - x_min);
}

function isURL(data) {
    const urlPattern = /^(https?:\/\/)?([\w-]+(\.[\w-]+)+)([\w.,@?^=%&:/~+#-]*[\w@?^=%&/~+#-])?$/i;
    return urlPattern.test(data.trim());
}

function extractURLs(text) {
    const urlPattern = /(https?:\/\/[^\s]+)/gi;
    return text.match(urlPattern) || [];
}

function extractPhoneNumbers(text) {
    const phonePattern = /(\+?[0-9]{1,4}[\s\-]*(?:\([0-9]{1,4}\)[\s\-]*)?[0-9]{2,4}[\s\-]?[0-9]{2,4}[\s\-]?[0-9]{2,4})/g;
    const matches = text.match(phonePattern) || [];
    return matches.filter(p => p.replace(/\D/g, '').length >= 7);
}

function extractDomain(url) {
    const domainPattern = /^(?:https?:\/\/)?(?:www\.)?([^\/:]+)/i;
    const match = url.match(domainPattern);
    return match ? match[1] : null;
}

function countSubdomains(url) {
    const domain = extractDomain(url);
    if (!domain) return 0;
    const subdomainParts = domain.split('.');
    const count = subdomainParts.length - 2;
    return count > 0 ? count : 0;
}

function isIpAddress(domain) {
    if (!domain) return false;
    const ipPattern = /^(?:\d{1,3}\.){3}\d{1,3}$/;
    return ipPattern.test(domain);
}

function hasHttps(url) {
    return url.toLowerCase().startsWith("https://");
}

function countSpecialCharacters(url) {
    const specialCharPattern = /[!@#$%^&*(),.?":{}|<>]/g;
    const matches = url.match(specialCharPattern);
    return matches ? matches.length : 0;
}

function countUppercaseRatio(text) {
    const letters = (text.match(/[a-zA-ZáéíóöőúüűÁÉÍÓÖŐÚÜŰ]/g) || []).length;
    const uppercaseCount = (text.match(/[A-Z]/g) || []).length;
    return letters > 0 ? uppercaseCount / letters : 0;
}

function countKeywords(text, keywords = []) {
    if (!text || !keywords.length) return 0;
    const lowerText = text.toLowerCase();
    let count = 0;
    for (const kw of keywords) {
        if (lowerText.includes(kw.toLowerCase())) {
            count++;
        }
    }
    return count;
}

function isPhoneNumber(data) {
    const cleaned = data.trim().replace(/[\s\-\(\)\.]/g, '');
    const phonePattern = /^(\+?[0-9]{7,15})$/;
    return phonePattern.test(cleaned);
}

function isEmailFormat(text) {
    const lower = text.toLowerCase();
    return (lower.includes("from:") || lower.includes("subject:") || lower.includes("to:"));
}

function countRepeatedPatterns(digits) {
    let repeats = 0;
    const matchSame = digits.match(/(.)\1{2,}/g);
    if (matchSame) repeats += matchSame.length;
    const sequences = ["0123", "1234", "2345", "3456", "4567", "5678", "6789"];
    for (const seq of sequences) {
        if (digits.includes(seq)) repeats++;
    }
    return repeats;
}

// Csak a gépnév, kisbetűvel (a ?, # és a felhasználónév@ rész nélkül)
function extractHost(url) {
    return (extractDomain(url) || '').split(/[?#]/)[0].split('@').pop().toLowerCase();
}

function isShortenedUrl(url) {
    const host = extractHost(url);
    return URL_SHORTENERS.some(s => host === s || host.endsWith('.' + s));
}

function hasSuspiciousTld(url) {
    return SUSPICIOUS_TLDS.includes(extractHost(url).split('.').pop());
}

// Az aldomaineket is elfogadja: mail.google.com -> google.com
// Az elejét nézni hiba lenne: a google.com.csalo.ru NEM ismert oldal
function isKnownDomain(url) {
    const parts = extractHost(url).split('.');
    return parts.some((_, i) => i < parts.length - 1 && KNOWN_DOMAINS.has(parts.slice(i).join('.')));
}

function countDigitRatio(text) {
    return text.length > 0 ? (text.match(/\d/g) || []).length / text.length : 0;
}

// Hány mappa/fájl van a domain után: https://a.com/b/c -> 2
function countPathDepth(url) {
    const path = url.replace(/^https?:\/\//i, '').split(/[?#]/)[0];
    return path.split('/').slice(1).filter(Boolean).length;
}

function countExclamations(text) {
    return (text.match(/!/g) || []).length;
}

// Pénzösszeg: szám és pénznem egymás mellett ($500, 200 RON, 5 000 Ft)
function hasMoneyAmount(text) {
    return /(?:[$€£]|\b(?:usd|eur|gbp|ron|huf))\s?\d/i.test(text)
        || /\d\s?(?:[$€£]|(?:usd|eur|euro|euró|gbp|ron|lei|huf|forint|dollars?|pounds?)(?![a-z]))/i.test(text)
        || /\d\s?Ft(?![a-z])/.test(text);
}

// A linkekben lévő számsorok nem telefonszámok, ezért a linkeket előbb kivesszük
function hasPhoneNumber(text) {
    return extractPhoneNumbers(text.replace(/https?:\/\/[^\s]+/gi, ' ')).length > 0;
}

// ==========================================
// FEATURE VEKTOROK A HÁLÓNAK (0-1 közötti értékek, súlyozás nélkül)
// ==========================================

const URL_FEATURE_NAMES = ['P1_url_hossz', 'P2_domain_hossz', 'P3_subdomainek', 'P4_kulcsszavak',
                           'P5_ip_cim', 'P6_spec_karakterek', 'P7_nincs_https',
                           'P8_linkrovidito', 'P9_gyanus_vegzodes', 'P10_szamjegy_arany', 'P11_utvonal_melyseg',
                           'P12_ismert_oldal'];

function urlFeatureVector(url) {
    const domain = extractDomain(url) || '';
    return [
        normalize(url.length, 20, 120),
        normalize(domain.length, 5, 40),
        normalize(countSubdomains(url), 0, 4),
        normalize(countKeywords(url, DICTIONARIES.suspicious), 0, 3),
        isIpAddress(domain) ? 1 : 0,
        normalize(countSpecialCharacters(url), 0, 5),
        hasHttps(url) ? 0 : 1,
        isShortenedUrl(url) ? 1 : 0,
        hasSuspiciousTld(url) ? 1 : 0,
        normalize(countDigitRatio(url), 0, 0.3),
        normalize(countPathDepth(url), 0, 6),
        isKnownDomain(url) ? 1 : 0
    ];
}

const TEXT_FEATURE_NAMES = ['T1_hossz', 'T2_surgetes', 'T3_felelemkeltes', 'T4_tekintely',
                            'T5_penzugyi', 'T6_cta', 'T7_szemelyes_adat', 'T8_nagybetuk', 'T9_van_link',
                            'T10_felkialtojelek', 'T11_penzosszeg', 'T12_telefonszam'];

function textFeatureVector(text) {
    return [
        normalize(text.length, 50, 300),
        normalize(countKeywords(text, DICTIONARIES.suspicious), 0, 3),
        normalize(countKeywords(text, DICTIONARIES.fear), 0, 3),
        normalize(countKeywords(text, DICTIONARIES.authority), 0, 3),
        normalize(countKeywords(text, DICTIONARIES.financial), 0, 3),
        normalize(countKeywords(text, CTA_PHRASES), 0, 2),
        normalize(countKeywords(text, DICTIONARIES.personal_info), 0, 3),
        normalize(countUppercaseRatio(text), 0, 0.4),
        extractURLs(text).length > 0 ? 1 : 0,
        normalize(countExclamations(text), 0, 5),
        hasMoneyAmount(text) ? 1 : 0,
        hasPhoneNumber(text) ? 1 : 0
    ];
}

module.exports = {
    FEATURE_VERSION, URL_FEATURE_NAMES, TEXT_FEATURE_NAMES, CTA_PHRASES,
    DICTIONARIES, HIGH_RISK_COUNTRY_CODES, PREMIUM_RATE_PREFIXES,
    normalize, isURL, extractURLs, extractPhoneNumbers, extractDomain, countSubdomains,
    isIpAddress, hasHttps, countSpecialCharacters, countUppercaseRatio, countKeywords,
    isPhoneNumber, isEmailFormat, countRepeatedPatterns,
    isShortenedUrl, hasSuspiciousTld, isKnownDomain, countDigitRatio, countPathDepth,
    countExclamations, hasMoneyAmount, hasPhoneNumber,
    urlFeatureVector, textFeatureVector
};
