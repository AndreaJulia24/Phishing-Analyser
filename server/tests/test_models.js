// Does the server say the same as Python? Run: node server/tests/test_models.js
const { scoreLink } = require('../ml/link_score');
const { scoreText } = require('../ml/text_score');
const models = {
    ...require('../ml/models'),
    scoreLink,
    scoreEmail: (text) => scoreText(text, 'email'),
    scoreSms: (text) => scoreText(text, 'sms'),
};
const examples = require('./model_examples.json');      // real rows with the answers calculated in Python

const TITLES = {
    emailModel: 'EMAIL XGBoost: mennyire csalás? (0 = rendes, 1 = csalás)',
    smsModel: 'SMS XGBoost: mennyire csalás? (0 = rendes, 1 = csalás)',
    linkModel: 'LINK XGBoost: mennyire csalás? (0 = rendes, 1 = csalás)',
    finalNet: 'VÉGSŐ HÁLÓ: risk_score (0 = biztonságos, 100 = csalás)',
    scoreLink: 'BEÍRT LINK → PONT: a szerver mindent maga számol ki a linkből (0 = rendes, 1 = csalás)',
    scoreEmail: 'BEÍRT EMAIL → PONT: a szerver a jelentést is érti (0 = rendes, 1 = csalás)',
    scoreSms: 'BEÍRT SMS → PONT: a szerver a jelentést is érti (0 = rendes, 1 = csalás)',
};
const ALLOWED = 0.001;      // a smaller difference is only rounding

async function main() {
    let wrong = 0;

    for (const [name, rows] of Object.entries(examples)) {
        console.log(`\n${TITLES[name]}`);
        console.log('  példa   Python szerint   szerver szerint   eltérés');
        let biggest = 0;
        for (const [i, row] of rows.entries()) {
            const server = await models[name](row.features ?? row.scores ?? row.link ?? row.text);
            const difference = Math.abs(server - row.python);
            biggest = Math.max(biggest, difference);
            const input = row.scores ? Object.entries(row.scores).map(([part, score]) => `${part} ${score}`).join(' + ') : row.link ?? row.text?.split('\n')[0].slice(0, 60) ?? '';
            console.log(`  ${`${i + 1}.`.padEnd(5)} ${row.python.toFixed(6).padStart(16)} ${server.toFixed(6).padStart(17)} ${difference.toFixed(6).padStart(9)} ${difference < ALLOWED ? '✅' : '❌'}   ${input}`);
        }
        if (biggest >= ALLOWED) wrong++;
        console.log(`  → a legnagyobb eltérés: ${biggest.toFixed(6)} ${biggest < ALLOWED ? '(csak kerekítés)' : '(ez már hiba!)'}`);
    }

    console.log(wrong ? `\n❌ ${wrong} modell mást mond, mint a Python.` : '\n✅ A szerver ugyanazt számolja, mint a Python.');
    process.exitCode = wrong ? 1 : 0;
}

main();
