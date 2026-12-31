// Connects the pieces: message -> scores of the XGBoost models -> final net + two rules -> risk_score (0-100)
const { extractURLs, popularity, isFreeHosting, isShortenedUrl } = require('../features');
const { finalNet } = require('./models');
const { scoreLink } = require('./link_score');
const { scoreText } = require('./text_score');

const SUSPICIOUS = 40;          // from this risk_score the message is suspicious
const SCAM = 80;                // above this it is probably a scam
const DANGEROUS_LINK = 0.9;     // measured on the test emails: this limit gives no new false alarm
const TRUSTED_SCORE = 0.1;      // a trusted site cannot get more than this
const TOP_10000 = 0.36;         // popularity() of the 10 000th most visited site

// The links of a text. "www.example.com" is a link too, even without https://
function findLinks(text) {
    return [...new Set(extractURLs(text.replace(/(^|[\s(<"'])www\./gi, '$1https://www.')))];
}

// A very popular site which writes its own content: accounts.google.com yes, someone.weebly.com or bit.ly no
function isTrustedLink(link) {
    let url;
    try { url = new URL(/^https?:\/\//i.test(link) ? link : `https://${link}`); } catch { return false; }
    if (url.username || url.password) return false;                                  // https://google.com:x@scam.com opens scam.com
    if (/https?(:|%3a)/i.test(url.pathname + url.search + url.hash)) return false;    // google.com/url?q=https://scam.com goes further
    return popularity(url.href) >= TOP_10000 && !isFreeHosting(url.href) && !isShortenedUrl(url.href);
}

function checkLink(link) {
    const trusted = isTrustedLink(link);
    const score = scoreLink(link);
    return { link, trusted, score: trusted ? Math.min(score, TRUSTED_SCORE) : score };
}

// The headers of a copied email are not part of the text: the models learned from "subject + body"
function withoutHeaders(text) {
    const lines = text.split(/\r?\n/);
    const isHeader = (line) => /^\s*(from|to|cc|date|sent|feladó|címzett|dátum|de la|către|data)\s*:/i.test(line);
    while (lines.length > 1 && isHeader(lines[0])) lines.shift();
    lines[0] = lines[0].replace(/^\s*(subject|tárgy|subiect)\s*:\s*/i, '');
    return lines.filter((line, i) => i > 5 || !isHeader(line)).join('\n').trim() || text;
}

// type: 'email', 'sms' or 'link'
async function analyzeMessage(message, type) {
    const links = (type === 'link' ? [message.trim()] : findLinks(message)).map(checkLink);
    const worstLink = links.reduce((worst, link) => (link.score > (worst?.score ?? -1) ? link : worst), null);      // the most dangerous one counts
    const text = type === 'link' ? null : await scoreText(type === 'email' ? withoutHeaders(message) : message, type);

    const scores = { link: worstLink?.score ?? null };
    if (type !== 'link') scores[type] = text;
    let risk = finalNet(scores);

    // the final net can be too kind: a friendly text does not make a scam link safe
    const dangerousLink = worstLink !== null && worstLink.score >= DANGEROUS_LINK;
    if (dangerousLink) risk = Math.max(risk, SUSPICIOUS);

    return { risk, text, links, worstLink, dangerousLink };
}

module.exports = { analyzeMessage, findLinks, isTrustedLink, SUSPICIOUS, SCAM };
