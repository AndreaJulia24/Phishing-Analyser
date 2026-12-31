// How suspicious is a link? 27 features (features.js) + the letter patterns -> link XGBoost -> 0 (normal) ... 1 (scam)
const path = require('path');
const { URL_FEATURE_NAMES, urlFeatureVector } = require('../features');
const { MODEL_DIR, linkModel } = require('./models');
const { readNpz } = require('./npz');

// for every possible piece of a link: how rare it is (idf) and how suspicious it is (weights), learned in the notebook
const { idf, weights, bias } = readNpz(path.join(MODEL_DIR, 'url_letters.npz'));

// MurmurHash3: turns a piece of text into a number, always the same one. Python (scikit-learn) uses it too.
function hash(text) {
    const bytes = Buffer.from(text, 'utf8');
    const mix = (k) => {
        k = Math.imul(k, 0xcc9e2d51);
        return Math.imul((k << 15) | (k >>> 17), 0x1b873593);
    };
    let h = 0;
    const whole = bytes.length - (bytes.length % 4);
    for (let i = 0; i < whole; i += 4) {
        h ^= mix(bytes.readInt32LE(i));
        h = (Math.imul((h << 13) | (h >>> 19), 5) + 0xe6546b64) | 0;
    }
    let rest = 0;
    for (let i = bytes.length - 1; i >= whole; i--) rest = (rest << 8) | bytes[i];
    h ^= mix(rest) ^ bytes.length;
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return h ^ (h >>> 16);
}

// Cuts the link into pieces of 2-5 letters and counts them: "^pay" -> "^p", "pa", "ay", "^pa", "pay", "^pay"
function countPieces(link) {
    const letters = [...`^${link}`.toLowerCase()];           // "^" = the beginning of the link
    const counts = new Map();
    for (let size = 2; size <= 5; size++) {
        for (let i = 0; i + size <= letters.length; i++) {
            const place = Math.abs(hash(letters.slice(i, i + size).join(''))) % idf.length;
            counts.set(place, (counts.get(place) || 0) + 1);
        }
    }
    return counts;
}

// The opinion of the text model: above 0 the letters look like a scam link, below 0 like a normal one
function letterPattern(link) {
    let sum = 0, length = 0;
    for (const [place, count] of countPieces(link)) {
        const value = (1 + Math.log(count)) * idf[place];    // rare pieces are worth more
        sum += value * weights[place];
        length += value * value;
    }
    return sum / Math.sqrt(length) + bias[0];                // so a long link does not get a bigger number just because it is long
}

function scoreLink(link) {
    const bare = link.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '');
    const url = /^https?:\/\//i.test(link.trim()) ? link.trim() : `https://${link.trim()}`;      // "google.com" -> like the browser opens it
    const vector = urlFeatureVector(url).map((value) => Number(value.toFixed(6)));               // the training data has 6 decimals too
    const features = Object.fromEntries(URL_FEATURE_NAMES.map((name, i) => [name, vector[i]]));
    return linkModel({ ...features, betuminta: letterPattern(bare) });
}

module.exports = { scoreLink, letterPattern };
