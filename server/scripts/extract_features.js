// Kaggle CSV -> feature CSV a háló tanításához.
//
// Használat (a projekt főmappájából):
//   node server/scripts/extract_features.js url
//   node server/scripts/extract_features.js text
//
// Bemenet:  machine_learning/data/raw/        (almappákban is keresi a fájlokat)
// Kimenet:  machine_learning/data/processed/  urls_features.csv, texts_features.csv

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parse } = require('csv-parse');
const { stringify } = require('csv-stringify/sync');

const F = require('../features');
const { evaluateUrlFeatures, evaluateTextFeatures } = require('../index');
const t = require('../messages').hu;

const ML_DATA = path.join(__dirname, '..', '..', 'machine_learning', 'data');
const RAW_DIR = path.join(ML_DATA, 'raw');
const OUT_DIR = path.join(ML_DATA, 'processed');

// ==========================================
// BEÁLLÍTÁSOK: melyik fájl, melyik oszlop, mit jelent a címke
// ==========================================
const EMAIL = { textColumns: ['subject', 'body'], labelColumn: 'label', labels: { '1': 1, '0': 0 } };

const CONFIG = {
    url: {
        output: 'urls_features.csv',
        names: F.URL_FEATURE_NAMES,
        prepare: withNeutralScheme,
        vector: F.urlFeatureVector,
        ruleScore: url => evaluateUrlFeatures(url, t).score,
        sources: [
            // A "defacement" és a "malware" nem adathalászat, ezért kimarad.
            { file: 'malicious_phish', textColumns: ['url'], labelColumn: 'type', labels: { phishing: 1, benign: 0 } }
        ]
    },
    text: {
        output: 'texts_features.csv',
        names: F.TEXT_FEATURE_NAMES,
        prepare: text => text,
        vector: F.textFeatureVector,
        ruleScore: text => evaluateTextFeatures(text, t).pureTextScore,
        // Kimarad: phishing_email, Enron, Ling. Ezekben minden kisbetűs és a linkek is
        // szét vannak szedve, így a T8 (nagybetűk) és a T9 (van link) mindig 0 lenne.
        sources: [
            { file: 'CEAS_08', ...EMAIL },
            { file: 'SpamAssasin', ...EMAIL },
            { file: 'Nazario', ...EMAIL },
            { file: 'Nigerian_Fraud', ...EMAIL },
            { file: 'sms_spam_collection', textColumns: ['message'], labelColumn: 'label', labels: { spam: 1, ham: 0 } }
        ]
    }
};

// ==========================================
// SEGÉDFÜGGVÉNYEK
// ==========================================

// Az adathalmazban a legtöbb link http(s):// nélkül szerepel, és ez a két osztályban nem
// egyforma arányú. A háló így az adatgyűjtés módját tanulná meg, nem a csalást.
// Ezért minden link a címkétől függetlenül, fele-fele arányban kap http:// vagy https://
// előtagot (a link hash-e alapján, így minden futás ugyanazt adja).
function withNeutralScheme(url) {
    const bare = url.replace(/^https?:\/\//i, '');
    if (!bare) return '';
    const even = crypto.createHash('md5').update(bare).digest()[0] % 2 === 0;
    return (even ? 'https://' : 'http://') + bare;
}

function findRawFile(prefix) {
    const hit = fs.readdirSync(RAW_DIR, { recursive: true })
        .find(f => path.basename(f).startsWith(prefix) && f.endsWith('.csv'));
    if (!hit) throw new Error(`Nem található: ${prefix}*.csv a(z) ${RAW_DIR} mappában`);
    return path.join(RAW_DIR, hit);
}

// 1 = csaló, 0 = rendben, null = ismeretlen
function toLabel(value, labels) {
    const key = String(value ?? '').trim().toLowerCase();
    return Object.hasOwn(labels, key) ? labels[key] : null;
}

// ==========================================
// FŐ PROGRAM
// ==========================================
async function main() {
    const type = process.argv[2];
    if (!Object.hasOwn(CONFIG, type ?? '')) {
        console.error('Használat: node server/scripts/extract_features.js url|text');
        process.exit(1);
    }
    const cfg = CONFIG[type];
    const seen = new Set();
    const rows = [];
    const summary = [];

    for (const src of cfg.sources) {
        const s = { fájl: src.file, csaló: 0, rendben: 0, üres: 0, duplikált: 0, más_címke: 0 };
        const records = fs.createReadStream(findRawFile(src.file))
            .pipe(parse({ columns: true, bom: true, relax_quotes: true, relax_column_count: true }));

        for await (const row of records) {
            const label = toLabel(row[src.labelColumn], src.labels);
            if (label === null) { s.más_címke++; continue; }

            const raw = cfg.prepare(src.textColumns.map(c => row[c] || '').join('\n').trim());
            if (!raw) { s.üres++; continue; }
            if (seen.has(raw)) { s.duplikált++; continue; }
            seen.add(raw);

            rows.push([...cfg.vector(raw).map(v => v.toFixed(6)), cfg.ruleScore(raw).toFixed(2), label]);
            if (label === 1) s.csaló++; else s.rendben++;
        }
        summary.push(s);
    }

    fs.mkdirSync(OUT_DIR, { recursive: true });
    const outPath = path.join(OUT_DIR, cfg.output);
    fs.writeFileSync(outPath, stringify(rows, { header: true, columns: [...cfg.names, 'rule_score', 'label'] }));

    const phishing = summary.reduce((n, s) => n + s.csaló, 0);
    console.table(summary);
    console.log(`Összesen: ${rows.length} sor, ebből csaló: ${phishing}, rendben: ${rows.length - phishing}`);
    console.log(`Feature verzió: ${F.FEATURE_VERSION}`);
    console.log(`Mentve: ${outPath}`);
}

main().catch(err => {
    console.error('Hiba:', err.message);
    process.exit(1);
});
