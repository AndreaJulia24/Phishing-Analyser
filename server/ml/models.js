// Opens the models trained in the notebook (machine_learning/models) and calculates with them.
// Nothing is trained here: the files hold only numbers, and we do the same steps as Python.
const fs = require('fs');
const path = require('path');

const MODEL_DIR = path.join(__dirname, '../../machine_learning/models');
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(MODEL_DIR, file), 'utf8'));

// turns any number into a probability between 0 and 1
const sigmoid = (x) => 1 / (1 + Math.exp(-x));

// Walks through one tree: at every node one question ("is this feature smaller than ...?"), left = yes, right = no
function treeAnswer(tree, features) {
    let node = 0;
    while (tree.left_children[node] !== -1) {
        const value = features[tree.split_indices[node]];
        node = value < tree.split_conditions[node] ? tree.left_children[node] : tree.right_children[node];
    }
    return tree.split_conditions[node];      // at the end of the way this is the opinion of the tree
}

// XGBoost = hundreds of small trees, their opinions are added together. Returns a function: features -> scam probability
function loadXgboost(file) {
    const { learner } = readJson(file);
    const { trees } = learner.gradient_booster.model;
    // XGBoost works with 32 bit numbers, so we round the same way (else 0.1 < 0.1 could go the wrong way)
    for (const tree of trees) tree.split_conditions = tree.split_conditions.map(Math.fround);
    const [start] = JSON.parse(learner.learner_model_param.base_score);
    const names = learner.feature_names;

    return (features) => {
        const values = names.map((name) => {
            if (!Number.isFinite(features[name])) throw new Error(`${file}: missing feature "${name}"`);
            return Math.fround(features[name]);
        });
        const sum = trees.reduce((total, tree) => total + treeAnswer(tree, values), Math.log(start / (1 - start)));
        return sigmoid(sum);
    };
}

// The final net: 6 inputs -> 8 neurons -> 1 risk_score (0-100). What the message does not have stays null.
function loadFinalNet(file) {
    const net = readJson(file);
    const weighted = (weights, inputs, bias) => weights.reduce((sum, weight, i) => sum + weight * inputs[i], bias);

    return ({ email = null, sms = null, link = null }) => {
        const scores = [email, sms, link];
        const inputs = [...scores.map((score) => score ?? 0), ...scores.map((score) => (score === null ? 0 : 1))];
        const neurons = net.hidden_weights.map((weights, i) => Math.max(0, weighted(weights, inputs, net.hidden_bias[i])));
        return 100 * sigmoid(weighted(net.output_weights, neurons, net.output_bias));
    };
}

module.exports = {
    MODEL_DIR,
    meaningReaders: readJson('meaning_readers.json'),
    emailModel: loadXgboost('email_xgb_meaning.json'),
    smsModel: loadXgboost('sms_xgb_meaning.json'),
    linkModel: loadXgboost('url_xgb.json'),
    finalNet: loadFinalNet('final_net_meaning.json'),
};
