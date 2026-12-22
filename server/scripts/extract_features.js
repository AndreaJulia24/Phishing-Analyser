// Kaggle CSV -> feature CSV for training the network.
//
// Usage (from the project root):
//   node server/scripts/extract_features.js url
//   node server/scripts/extract_features.js text
//
// Input:   machine_learning/data/raw/        (subfolders are searched too)
// Output:  machine_learning/data/processed/  urls_features.csv, texts_features.csv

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
// CONFIG: which file, which column, what the label means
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
            // "defacement" and "malware" are not phishing, so they are skipped.
            { file: 'malicious_phish', textColumns: ['url'], labelColumn: 'type', labels: { phishing: 1, benign: 0 } }
        ]
    },
    text: {
        output: 'texts_features.csv',
        names: F.TEXT_FEATURE_NAMES,
        prepare: text => text,
        vector: F.textFeatureVector,
        ruleScore: text => evaluateTextFeatures(text, t).pureTextScore,
        // Left out: phishing_email, Enron, Ling. They are all lowercase and their links are
        // broken apart, so T8 (capital letters) and T9 (has link) would always be 0.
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
// HELPERS
// ==========================================

// Most links in the dataset have no http(s)://, and the share differs between the two
// classes. The network would learn how the data was collected, not what phishing is.
// So every link gets http:// or https:// with a 50/50 split, regardless of its label
// (based on the hash of the link, so every run gives the same result).
function withNeutralScheme(url) {
    const bare = url.replace(/^https?:\/\//i, '');
    if (!bare) return '';
    const even = crypto.createHash('md5').update(bare).digest()[0] % 2 === 0;
    return (even ? 'https://' : 'http://') + bare;
}

function findRawFile(prefix) {
    const hit = fs.readdirSync(RAW_DIR, { recursive: true })
        .find(f => path.basename(f).startsWith(prefix) && f.endsWith('.csv'));
    if (!hit) throw new Error(`Not found: ${prefix}*.csv in ${RAW_DIR}`);
    return path.join(RAW_DIR, hit);
}

// 1 = phishing, 0 = legit, null = unknown
function toLabel(value, labels) {
    const key = String(value ?? '').trim().toLowerCase();
    return Object.hasOwn(labels, key) ? labels[key] : null;
}

// ==========================================
// MAIN
// ==========================================
async function main() {
    const type = process.argv[2];
    if (!Object.hasOwn(CONFIG, type ?? '')) {
        console.error('Usage: node server/scripts/extract_features.js url|text');
        process.exit(1);
    }
    const cfg = CONFIG[type];
    const seen = new Set();
    const rows = [];
    const summary = [];

    for (const src of cfg.sources) {
        const s = { file: src.file, phishing: 0, legit: 0, empty: 0, duplicate: 0, other_label: 0 };
        const records = fs.createReadStream(findRawFile(src.file))
            .pipe(parse({ columns: true, bom: true, relax_quotes: true, relax_column_count: true }));

        for await (const row of records) {
            const label = toLabel(row[src.labelColumn], src.labels);
            if (label === null) { s.other_label++; continue; }

            const raw = cfg.prepare(src.textColumns.map(c => row[c] || '').join('\n').trim());
            if (!raw) { s.empty++; continue; }
            if (seen.has(raw)) { s.duplicate++; continue; }
            seen.add(raw);

            rows.push([...cfg.vector(raw).map(v => v.toFixed(6)), cfg.ruleScore(raw).toFixed(2), label]);
            if (label === 1) s.phishing++; else s.legit++;
        }
        summary.push(s);
    }

    fs.mkdirSync(OUT_DIR, { recursive: true });
    const outPath = path.join(OUT_DIR, cfg.output);
    fs.writeFileSync(outPath, stringify(rows, { header: true, columns: [...cfg.names, 'rule_score', 'label'] }));

    const phishing = summary.reduce((n, s) => n + s.phishing, 0);
    console.table(summary);
    console.log(`Total: ${rows.length} rows, phishing: ${phishing}, legit: ${rows.length - phishing}`);
    console.log(`Feature version: ${F.FEATURE_VERSION}`);
    console.log(`Saved: ${outPath}`);
}

main().catch(err => {
    console.error('Error:', err.message);
    process.exit(1);
});
