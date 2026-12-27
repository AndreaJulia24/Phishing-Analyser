// Kaggle CSV -> feature CSV for training the network.
//
// Usage (from the project root):
//   node server/scripts/extract_features.js url
//   node server/scripts/extract_features.js email
//   node server/scripts/extract_features.js sms
//
// Input:   machine_learning/data/raw/        (subfolders are searched too)
// Output:  machine_learning/data/processed/  urls_features.csv, emails_features.csv, sms_features.csv,
//                                            email_links.csv (the links found in the emails)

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

// Emails and SMS use the same 22 text features, but each gets its own CSV and its own network.
const TEXT = {
    names: F.TEXT_FEATURE_NAMES,
    prepare: text => text,
    vector: F.textFeatureVector,
    ruleScore: text => evaluateTextFeatures(text, t).pureTextScore
};

const CONFIG = {
    url: {
        output: 'urls_features.csv',
        names: F.URL_FEATURE_NAMES,
        prepare: withNeutralPrefix,
        vector: F.urlFeatureVector,
        ruleScore: url => evaluateUrlFeatures(url, t).score,
        sources: [
            // "defacement" and "malware" are not phishing, so they are skipped.
            // From row 555186 on, the "phishing" and "benign" labels are swapped in the Kaggle file
            // (paypal clones are "benign", usatoday.com is "phishing"), so we swap them back.
            {
                file: 'malicious_phish', textColumns: ['url'], labelColumn: 'type', labels: { phishing: 1, benign: 0 },
                fixLabel: (label, rowIndex) => rowIndex >= 555186 ? 1 - label : label
            },
            // Well-known sites as legit links: in the Kaggle data most short, bare domains are phishing.
            // Every 25th row = 40 000 sites, spread over the whole top 1 million list.
            { file: 'top-1m', header: ['rank', 'domain'], textColumns: ['domain'], label: 0, every: 25 }
        ]
    },
    email: {
        ...TEXT,
        output: 'emails_features.csv',
        // For the final network: URL features of every link in every email.
        // email_row = row number in emails_features.csv, starting from 0. The last column is the link itself.
        linksOutput: 'email_links.csv',
        // Left out: phishing_email, Enron, Ling. They are all lowercase and their links are
        // broken apart, so T8 (capital letters) and T9 (has link) would always be 0.
        sources: [
            { file: 'CEAS_08', ...EMAIL },
            { file: 'SpamAssasin', ...EMAIL },
            { file: 'Nazario', ...EMAIL },
            { file: 'Nigerian_Fraud', ...EMAIL }
        ]
    },
    sms: {
        ...TEXT,
        output: 'sms_features.csv',
        sources: [
            // Not UTF-8: read as UTF-8, every pound sign would be lost (T11).
            // 50 messages are split over the unnamed extra columns, so those are joined back.
            {
                file: 'spam.csv', encoding: 'latin1', header: ['label', 'message', 'extra1', 'extra2', 'extra3'],
                textColumns: ['message', 'extra1', 'extra2', 'extra3'], labelColumn: 'label', labels: { spam: 1, ham: 0 }
            }
        ]
    }
};

// ==========================================
// HELPERS
// ==========================================

// Most links in the dataset have no http(s):// and no www., and the share differs between
// the two classes. The network would learn how the data was collected, not what phishing is.
// So every link gets http:// or https://, and www. or nothing, with a 50/50 split, regardless
// of its label (based on the hash of the link, so every run gives the same result).
// Rows that are not links (binary garbage in the Kaggle file) become empty and are skipped.
function withNeutralPrefix(url) {
    const bare = url.replace(/^https?:\/\//i, '').replace(/^www\./i, '');
    if (!/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#]|$)/.test(bare)) return '';
    const hash = crypto.createHash('md5').update(bare).digest();
    const isIp = /^[\d.]+([:/?#]|$)/.test(bare);
    return (hash[0] % 2 ? 'http://' : 'https://') + (hash[1] % 2 && !isIp ? 'www.' : '') + bare;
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
        console.error('Usage: node server/scripts/extract_features.js url|email|sms');
        process.exit(1);
    }
    const cfg = CONFIG[type];
    const seen = new Set();
    const rows = [];
    const linkRows = [];
    const summary = [];

    for (const src of cfg.sources) {
        const s = { file: src.file, phishing: 0, legit: 0, empty: 0, duplicate: 0, other_label: 0 };
        const records = fs.createReadStream(findRawFile(src.file), src.encoding || 'utf8')
            .pipe(parse({ columns: src.header || true, bom: true, relax_quotes: true, relax_column_count: true }));

        let rowIndex = -1;
        for await (const row of records) {
            rowIndex++;
            if (src.every && rowIndex % src.every !== 0) continue;

            let label = src.label ?? toLabel(row[src.labelColumn], src.labels);
            if (label === null) { s.other_label++; continue; }
            if (src.fixLabel) label = src.fixLabel(label, rowIndex);

            const raw = cfg.prepare(src.textColumns.map(c => row[c]).filter(Boolean).join('\n').trim());
            if (!raw) { s.empty++; continue; }
            if (seen.has(raw)) { s.duplicate++; continue; }
            seen.add(raw);

            if (cfg.linksOutput) {
                for (const link of new Set(F.extractURLs(raw))) {
                    linkRows.push([rows.length, ...F.urlFeatureVector(link).map(v => v.toFixed(6)), link]);
                }
            }
            rows.push([...cfg.vector(raw).map(v => v.toFixed(6)), cfg.ruleScore(raw).toFixed(2), label]);
            if (label === 1) s.phishing++; else s.legit++;
        }
        summary.push(s);
    }

    fs.mkdirSync(OUT_DIR, { recursive: true });
    const outPath = path.join(OUT_DIR, cfg.output);
    fs.writeFileSync(outPath, stringify(rows, { header: true, columns: [...cfg.names, 'rule_score', 'label'] }));

    if (cfg.linksOutput) {
        const linksPath = path.join(OUT_DIR, cfg.linksOutput);
        fs.writeFileSync(linksPath, stringify(linkRows, { header: true, columns: ['email_row', ...F.URL_FEATURE_NAMES, 'link'] }));
        console.log(`Saved: ${linksPath} (${linkRows.length} links)`);
    }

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
