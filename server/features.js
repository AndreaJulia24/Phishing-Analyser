// Feature-ök számítása: ugyanezt használja a szerver és a háló tanítása is.
const path = require('path');
const fs = require('fs');

// Növelni kell, ha bármelyik feature vagy szótár változik, és utána újra kell tanítani a hálót.
const FEATURE_VERSION = 7;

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
const CTA_PHRASES = ["click the link", "click here", "verify your account", "restore access",
                     "kattintson ide", "kattintson a linkre", "kattints ide", "kattints a linkre", "erositse meg",
                     "click aici", "faceti clic", "accesati linkul", "confirmati"];

// P8: ismert linkrövidítők
const URL_SHORTENERS = ["bit.ly", "tinyurl.com", "t.co", "goo.gl", "ow.ly", "is.gd", "buff.ly",
                        "rebrand.ly", "cutt.ly", "shorturl.at", "rb.gy", "tiny.cc", "s.id", "v.gd"];

// P9: csalásoknál gyakran használt, olcsó vagy ingyenes domain végződések
const SUSPICIOUS_TLDS = ["xyz", "top", "tk", "ml", "ga", "cf", "gq", "club", "icu", "buzz", "click",
                         "link", "work", "rest", "cam", "monster", "live", "online", "site", "shop", "vip"];

// P23: belépésre vagy azonosításra utaló szavak egy linkben
const LOGIN_WORDS = ["login", "logon", "signin", "sign-in", "verify", "secure", "account", "update", "confirm",
                     "webscr", "password", "wallet", "billing", "invoice", "support", "suspend", "unlock",
                     "recover", "oauth"];

// P24: gyakran utánzott márkák
const BRANDS = ["paypal", "ebay", "amazon", "apple", "icloud", "microsoft", "outlook", "office365", "google",
                "facebook", "instagram", "netflix", "whatsapp", "dhl", "fedex", "ups", "usps", "chase",
                "wellsfargo", "bankofamerica", "hsbc", "santander", "itau", "bradesco", "visa", "mastercard",
                "steam", "dropbox", "linkedin", "yahoo", "adobe", "docusign"];

// T15: személytelen megszólítás (a csaló nem tudja a címzett nevét), ékezetek nélkül
const GENERIC_GREETING = new RegExp(
    '\\bdear\\s+(\\S+\\s+)?(customer|client|user|member|friend|sir|madam|account|beneficiary|winner)\\b'
    + '|\\b(kedves|tisztelt)\\s+(ugyfel|felhasznalo)|\\bstimate\\s+(client|utilizator)');

// T16: reklámok, nyeremények és ajánlatok szavai, ékezetek nélkül
const SALES_WORDS = ["free", "offer", "offers", "discount", "cheap", "price", "prices", "save", "sale", "deal", "buy",
                     "shop", "guaranteed", "bonus", "winner", "won", "win", "prize", "lottery", "congratulations",
                     "claim", "replica", "watches", "pills", "pharmacy", "medication", "viagra", "casino", "million",
                     "dollars", "investment", "earn", "income", "reward", "gift", "cash",
                     "ingyen", "ingyenes", "akcio", "kedvezmeny", "nyeremeny", "nyert", "ajandek",
                     "gratuit", "reducere", "premiu", "castigat", "cadou"];

// Kétrészes végződések: a bbc.co.uk neve "bbc", nem "co"
const SECOND_LEVEL = ["co", "com", "net", "org", "gov", "ac", "edu"];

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
// A lista népszerűség szerint rendezett, ezért a helyezést is eltároljuk (P27): google.com -> 1
let KNOWN_DOMAINS = new Map();
try {
    KNOWN_DOMAINS = new Map(fs.readFileSync(path.join(__dirname, 'data', 'known_domains.txt'), 'utf-8')
        .split(/\r?\n/).filter(Boolean).map((domain, i) => [domain, i + 1]));
} catch (err) {
    console.error('[Adatbázis] Hiba a known_domains.txt betöltésekor:', err.message);
}

// P25: oldalak, ahová bárki ingyen feltölthet tartalmat. "subdomains": csak az aldomainjeik
// (valaki.weebly.com), a "hosts" címei önmagukban is (docs.google.com).
let FREE_HOSTING = { subdomains: [], hosts: [] };
try {
    FREE_HOSTING = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'free_hosting.json'), 'utf-8'));
} catch (err) {
    console.error('[Adatbázis] Hiba a free_hosting.json betöltésekor:', err.message);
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

// A mondat írásjelei nem a link részei: "(lásd http://a.com)." -> http://a.com
// A záró zárójel marad, ha a linkben van nyitó párja: .../wiki/Mars_(planet)
function trimLinkEnd(url) {
    let end = url.length;
    while (end > 0) {
        const c = url[end - 1];
        const unpaired = c === ')' && !url.slice(0, end).includes('(');
        if (!unpaired && !".,;:!?'*]}".includes(c)) break;
        end--;
    }
    return url.slice(0, end);
}

function extractURLs(text) {
    const urlPattern = /(https?:\/\/[^\s<>"]+)/gi;
    return (text.match(urlPattern) || []).map(trimLinkEnd).filter(url => /^https?:\/\/\w/i.test(url));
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

// A szótárak ékezet nélküliek, ezért a szövegről is levesszük az ékezeteket (számla -> szamla).
// A hosszú kulcsszavak a szavak belsejében is számítanak: bankszámláját, jelszavát.
// A rövidek (legfeljebb 4 betű) csak a szó elején: a "risk" nincs benne az "asterisk"-ben.
// A WHOLE_WORDS szavai csak önállóan: a "pin" nincs benne a "shopping"-ban, a "cont" a "contact"-ban.
const WHOLE_WORDS = ["pin", "irs", "cont", "post", "card", "compromis"];

function hasKeyword(cleanText, keyword) {
    if (keyword.length > 4 && !WHOLE_WORDS.includes(keyword)) return cleanText.includes(keyword);
    const end = WHOLE_WORDS.includes(keyword) ? '(?![a-z0-9])' : '';
    return new RegExp('(?<![a-z0-9])' + keyword + end).test(cleanText);
}

function countKeywords(text, keywords = []) {
    if (!text || !keywords.length) return 0;
    const cleanText = removeAccents(text);
    return keywords.filter(keyword => hasKeyword(cleanText, keyword)).length;
}

// Csak egész szavakat számol: a "won" nincs benne a "wonderful"-ban
function countWholeWords(text, words) {
    const found = new Set(removeAccents(text).split(/[^a-z]+/));
    return words.filter(word => found.has(word)).length;
}

function removeAccents(text) {
    return text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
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

// 1 = a leglátogatottabb oldal, 0.2 = a lista vége (100 000.), 0 = nincs a listán. Logaritmikus,
// mert az 1. és a 100. hely között nagyobb a különbség, mint a 90 000. és a 90 100. között.
function popularity(url) {
    const parts = extractHost(url).split('.');
    const ranks = parts.slice(0, -1).map((_, i) => KNOWN_DOMAINS.get(parts.slice(i).join('.'))).filter(Boolean);
    return ranks.length > 0 ? 1 - 0.8 * Math.log10(Math.min(...ranks)) / 5 : 0;
}

// Az oldal tartalmát nem a domain tulajdonosa írja, ezért az ismert domain itt nem jelent biztonságot
function isFreeHosting(url) {
    const host = extractHost(url);
    return FREE_HOSTING.hosts.includes(host) || /\.blogspot\./.test(host)
        || FREE_HOSTING.subdomains.some(domain => host.endsWith('.' + domain));
}

// Ismert oldal, és a tartalma is a sajátja: paypal.com igen, valaki.weebly.com vagy bit.ly nem
function isTrustedSite(url) {
    return isKnownDomain(url) && !isFreeHosting(url) && !isShortenedUrl(url);
}

// A link részei: a domain neve és végződése, illetve a domain utáni útvonal és a ? utáni rész
// https://my.paypal.co.uk/a/b?x=1 -> name: "paypal", tld: "uk", registered: "paypal.co.uk", path: "/a/b", query: "?x=1"
function splitUrl(url) {
    const host = extractHost(url);
    const rest = url.toLowerCase().replace(/^https?:\/\//, '').replace(/^[^\/?#]*/, '');
    const urlPath = rest.split(/[?#]/)[0];
    const query = rest.slice(urlPath.length);
    if (isIpAddress(host)) return { host, name: host, tld: '', registered: host, path: urlPath, query };

    const parts = host.split('.');
    const tld = parts[parts.length - 1];
    const twoPart = parts.length > 2 && tld.length === 2 && SECOND_LEVEL.includes(parts[parts.length - 2]);
    const start = Math.max(0, parts.length - (twoPart ? 3 : 2));
    return { host, name: parts[start], tld, registered: parts.slice(start).join('.'), path: urlPath, query };
}

// A leghosszabb egybefüggő darab a domain után (a hosszú, véletlenszerű azonosítók miatt)
function longestPiece({ path: urlPath, query }) {
    return Math.max(...(urlPath + query).split(/[\/\-_.?=&#]/).map(piece => piece.length));
}

function countVowelRatio(name) {
    const letters = (name.match(/[a-z]/g) || []).length;
    return letters > 0 ? (name.match(/[aeiou]/g) || []).length / letters : 0;
}

// Shannon-entrópia: mennyire változatosak a betűk. aaaa -> 0, x7qk2 -> magas
function countEntropy(name) {
    const counts = {};
    for (const c of name) counts[c] = (counts[c] || 0) + 1;
    return Object.values(counts).reduce((sum, n) => sum - (n / name.length) * Math.log2(n / name.length), 0);
}

// Márkanév ott, ahol nem a márka saját domainje áll: paypal-login.com, csalo.ru/paypal/
function hasMisplacedBrand(url, { name, registered }) {
    const others = url.toLowerCase().replace(registered, ' ');
    return BRANDS.some(brand => others.includes(brand) || (name.includes(brand) && name !== brand));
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

function removeLinks(text) {
    return text.replace(/https?:\/\/[^\s]+/gi, ' ');
}

// A minta találatai a szavak számához képest
function countPerWord(text, pattern) {
    const words = text.split(/\s+/).filter(Boolean).length;
    return words > 0 ? (text.match(pattern) || []).length / words : 0;
}

// A linkekben lévő számsorok nem telefonszámok, ezért a linkeket előbb kivesszük
function hasPhoneNumber(text) {
    return extractPhoneNumbers(removeLinks(text)).length > 0;
}

// ==========================================
// FEATURE VEKTOROK A HÁLÓNAK (0-1 közötti értékek, súlyozás nélkül)
// ==========================================

const URL_FEATURE_NAMES = ['P1_url_hossz', 'P2_domain_hossz', 'P3_subdomainek', 'P4_kulcsszavak',
                           'P5_ip_cim', 'P6_spec_karakterek', 'P7_nincs_https',
                           'P8_linkrovidito', 'P9_gyanus_vegzodes', 'P10_szamjegy_arany', 'P11_utvonal_melyseg',
                           'P12_ismert_oldal', 'P13_utvonal_hossz', 'P14_utvonal_kotojelek',
                           'P15_utvonal_alahuzasok', 'P16_leghosszabb_darab', 'P17_php_oldal', 'P18_nev_hossz',
                           'P19_domain_szamjegyek', 'P20_nev_maganhangzok', 'P21_nev_entropia', 'P22_orszagkod',
                           'P23_belepes_szavak', 'P24_marka_rossz_helyen', 'P25_ingyenes_tarhely',
                           'P26_domain_kotojelek', 'P27_nepszeruseg'];

function urlFeatureVector(url) {
    const parts = splitUrl(url);
    const domain = extractDomain(url) || '';
    // P4, P23: a megbízható oldalak saját belépő oldala nem gyanús (paypal.com/signin)
    const trusted = isTrustedSite(url);
    return [
        normalize(url.length, 20, 120),
        normalize(domain.length, 5, 40),
        normalize(countSubdomains(url), 0, 4),
        trusted ? 0 : normalize(countKeywords(url, DICTIONARIES.suspicious), 0, 3),
        isIpAddress(domain) ? 1 : 0,
        normalize(countSpecialCharacters(url), 0, 5),
        hasHttps(url) ? 0 : 1,
        isShortenedUrl(url) ? 1 : 0,
        hasSuspiciousTld(url) ? 1 : 0,
        normalize(countDigitRatio(url), 0, 0.3),
        normalize(countPathDepth(url), 0, 6),
        isKnownDomain(url) ? 1 : 0,
        normalize(parts.path.length, 0, 80),
        normalize(parts.path.split('-').length - 1, 0, 6),
        normalize(parts.path.split('_').length - 1, 0, 5),
        normalize(longestPiece(parts), 0, 40),
        /\.(php|asp|cgi)/.test(parts.path) ? 1 : 0,
        normalize(parts.name.length, 0, 25),
        normalize(countDigitRatio(parts.host), 0, 0.3),
        countVowelRatio(parts.name),
        normalize(countEntropy(parts.name), 0, 4),
        /^[a-z]{2}$/.test(parts.tld) ? 1 : 0,
        trusted ? 0 : normalize(countKeywords(url, LOGIN_WORDS), 0, 2),
        hasMisplacedBrand(url, parts) ? 1 : 0,
        isFreeHosting(url) ? 1 : 0,
        normalize(parts.host.split('-').length - 1, 0, 3),
        popularity(url)
    ];
}

const TEXT_FEATURE_NAMES = ['T1_hossz', 'T2_surgetes', 'T3_felelemkeltes', 'T4_tekintely',
                            'T5_penzugyi', 'T6_cta', 'T7_szemelyes_adat', 'T8_nagybetuk', 'T9_van_link',
                            'T10_felkialtojelek', 'T11_penzosszeg', 'T12_telefonszam',
                            'T13_hosszu_szoveg', 'T14_ismeretlen_link', 'T15_szemelytelen_megszolitas',
                            'T16_reklam_szavak', 'T17_your_our', 'T18_you_we', 'T19_szamjegy_arany',
                            'T20_kerdojelek', 'T21_csupa_nagybetus_szavak', 'T22_en_szavak'];

function textFeatureVector(text) {
    const links = extractURLs(text);
    const plain = removeLinks(text);
    return [
        normalize(text.length, 50, 300),
        normalize(countKeywords(text, DICTIONARIES.suspicious), 0, 3),
        normalize(countKeywords(text, DICTIONARIES.fear), 0, 3),
        normalize(countKeywords(text, DICTIONARIES.authority), 0, 3),
        normalize(countKeywords(text, DICTIONARIES.financial), 0, 3),
        normalize(countKeywords(text, CTA_PHRASES), 0, 2),
        normalize(countKeywords(text, DICTIONARIES.personal_info), 0, 3),
        normalize(countUppercaseRatio(text), 0, 0.4),
        links.length > 0 ? 1 : 0,
        normalize(countExclamations(text), 0, 5),
        hasMoneyAmount(text) ? 1 : 0,
        hasPhoneNumber(text) ? 1 : 0,
        normalize(text.length, 300, 3000),
        links.some(link => !isKnownDomain(link)) ? 1 : 0,
        GENERIC_GREETING.test(removeAccents(plain)) ? 1 : 0,
        normalize(countWholeWords(plain, SALES_WORDS), 0, 3),
        normalize(countPerWord(plain, /\b(your|our)\b/gi), 0, 0.08),
        normalize(countPerWord(plain, /\b(you|we|us)\b/gi), 0, 0.08),
        normalize(countDigitRatio(plain), 0, 0.15),
        normalize((plain.match(/\?/g) || []).length, 0, 3),
        normalize(countPerWord(plain, /\b[A-Z]{3,}\b/g), 0, 0.2),
        normalize(countPerWord(plain, /\bi\b/gi), 0, 0.06)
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
    popularity, isFreeHosting, isTrustedSite, urlFeatureVector, textFeatureVector
};
