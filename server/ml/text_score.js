// How suspicious is an email or an SMS? Features (features.js) + the meaning of the text -> XGBoost -> 0 (normal) ... 1 (scam)
const path = require('path');
const { TEXT_FEATURE_NAMES, textFeatureVector } = require('../features');
const { emailModel, smsModel, meaningReaders } = require('./models');

// Free model from Hugging Face: it knows 50 languages and turns every text into 384 numbers (the same model as in the notebook)
const LANGUAGE_MODEL = 'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2';
const MAX_PIECES = 128;      // it reads only the beginning of the text (about 80-100 words), the same as in Python
const CACHE_DIR = path.join(__dirname, '../model_cache');      // it is downloaded only once, into this folder

const XGBOOST = { email: emailModel, sms: smsModel };
let languageModel;

// Opens the language model at the first message, later messages use the same one
function loadLanguageModel() {
    languageModel ??= import('@huggingface/transformers').then(async ({ env, AutoTokenizer, AutoModel, mean_pooling }) => {
        env.cacheDir = CACHE_DIR;
        const tokenizer = await AutoTokenizer.from_pretrained(LANGUAGE_MODEL);                    // cuts the text into word pieces
        const model = await AutoModel.from_pretrained(LANGUAGE_MODEL, { dtype: 'fp32' });         // word pieces -> numbers
        return { tokenizer, model, mean_pooling };
    });
    return languageModel;
}

// The text without links (the link model checks those) and without extra spaces, like in the notebook
function cleanText(text) {
    return [...text].slice(0, 5000).join('').replace(/(https?:\/\/|www\.)\S+/gi, ' ').replace(/\s+/g, ' ').trim();
}

// The 384 numbers of the text: two texts with the same meaning get similar numbers, even in different languages
async function meaningOf(text) {
    const { tokenizer, model, mean_pooling } = await loadLanguageModel();
    const pieces = tokenizer(cleanText(text), { truncation: true, max_length: MAX_PIECES });
    const ids = pieces.input_ids.data;
    ids[ids.length - 1] = BigInt(tokenizer.sep_token_id);      // a long text is cut, but it still needs the "end" sign (Python adds it too)
    const { last_hidden_state } = await model(pieces);
    return Array.from(mean_pooling(last_hidden_state, pieces.attention_mask).data);               // the average of the word pieces
}

// The reader from section 15: 384 numbers -> one opinion (above 0 the meaning looks like a scam)
function opinionOf(meaning, type) {
    const { weights, bias } = meaningReaders[type];
    return weights.reduce((sum, weight, i) => sum + weight * meaning[i], bias);
}

// type: 'email' or 'sms'
async function scoreText(text, type) {
    const vector = textFeatureVector(text).map((value) => Number(value.toFixed(6)));      // the training data has 6 decimals too
    const features = Object.fromEntries(TEXT_FEATURE_NAMES.map((name, i) => [name, vector[i]]));
    return XGBOOST[type]({ ...features, jelentes: opinionOf(await meaningOf(text), type) });
}

module.exports = { scoreText, meaningOf, loadLanguageModel };
