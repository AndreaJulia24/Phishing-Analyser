"""The final network: combines the text score, the link score and the link features of one message.

    email or SMS network -> text score    \
    URL network          -> link score     -> final network -> phishing / legit
    the 27 features of the link (P1-P27)  /

It is only needed when a message contains a link. With several links, the most dangerous one counts.
(The average of the links was better on real emails, but two harmless links next to a dangerous
one were enough to hide it.)
The text features are not inputs: with them the network got better on known email collections,
but worse on a collection it had never seen.
"""
from pathlib import Path

import numpy as np
import pandas as pd
import torch
from sklearn.metrics import roc_auc_score
from sklearn.model_selection import train_test_split
from torch import nn

from config import Config, FinalConfig
from data import DATA_DIR, load_frames
from model import FinalNet, PhishingNet
from train import EpochResult

MODELS_DIR = Path(__file__).parent / "models"
LINKS_FILE = DATA_DIR / "email_links.csv"


def load_network(model_type):
    """Returns a trained network, its Config and its feature names."""
    path = MODELS_DIR / f"{model_type}.pt"
    if not path.exists():
        raise FileNotFoundError(f"{path} not found. Run: python main.py --type {model_type}")
    saved = torch.load(path)
    cfg = Config(**saved["config"])
    model = PhishingNet(len(saved["feature_names"]), cfg.hidden_layers, cfg.activation)
    model.load_state_dict(saved["state"])
    return model.eval(), cfg, saved["feature_names"]


@torch.no_grad()
def _scores(network, rows):
    model, _, feature_names = network
    return model(torch.tensor(rows[feature_names].to_numpy("float32"))).numpy()


def _inputs(text_network, texts, links, link_names):
    """One row per message: text score, link score, link features. Row i of texts gets row i of links."""
    # The text gets a new link, so its two features about links must follow that link
    texts = texts.assign(T9_van_link=1.0, T14_ismeretlen_link=(links["P12_ismert_oldal"].to_numpy() == 0) * 1.0)
    return np.column_stack([_scores(text_network, texts), links["score"], links[link_names]])


def _pair(text_network, texts, links, link_names, n, rng):
    """Joins random messages with random links. Phishing = the text or the link is phishing.

    Half of the pairs are legit. The other half is split between the three phishing cases.
    """
    def pick(rows, label, count):
        return rows.iloc[rng.choice(np.flatnonzero(rows["label"] == label), count)]

    X, y = [], []
    for text_label, link_label, count in [(0, 0, n // 2), (1, 0, n // 6), (0, 1, n // 6), (1, 1, n // 6)]:
        X.append(_inputs(text_network, pick(texts, text_label, count), pick(links, link_label, count), link_names))
        y.append(np.full(count, max(text_label, link_label)))
    return np.concatenate(X), np.concatenate(y)


def load_examples(cfg):
    """Returns the train and validation examples: (text score, link score, link features) -> label.

    Only rows from the validation part of the three networks are used. They did not learn from
    these, so their scores are as uncertain here as on new messages. The test part stays unused.
    """
    parts = {"train": {}, "val": {}}
    networks = {name: load_network(name) for name in ("url", "email", "sms")}
    link_names = networks["url"][2]
    for name, network in networks.items():
        _, rows, _ = load_frames(network[1])
        if name == "url":
            rows = rows.assign(score=_scores(network, rows))
        parts["train"][name], parts["val"][name] = train_test_split(
            rows, test_size=cfg.val_split, stratify=rows["label"], random_state=cfg.random_seed)
        if name == "url":
            links = pd.read_csv(LINKS_FILE)
            links["score"] = _scores(network, links)
            worst_link = links.loc[links.groupby("email_row")["score"].idxmax()].set_index("email_row")

    rng = np.random.default_rng(cfg.random_seed)
    result = {"link_features": link_names}
    for part, rows in parts.items():
        n = cfg.pairs if part == "train" else int(cfg.pairs * cfg.val_split)
        # 1) real emails with their own links
        real = rows["email"][rows["email"].index.isin(worst_link.index)]
        real_X = np.column_stack([_scores(networks["email"], real), worst_link.loc[real.index, ["score", *link_names]]])
        examples = [(real_X, real["label"].to_numpy())]
        # 2) made-up pairs: real SMS almost never contain a link, and in the real emails
        #    a dangerous link next to a harmless text is too rare to learn from
        for source in ("email", "sms"):
            examples.append(_pair(networks[source], rows[source], rows["url"], link_names, n, rng))
        result[part] = (torch.tensor(np.concatenate([X for X, _ in examples]), dtype=torch.float32),
                        torch.tensor(np.concatenate([y for _, y in examples]), dtype=torch.float32))
        n_real, n_pairs = len(real), sum(len(y) for _, y in examples[1:])
        weights = torch.cat([torch.ones(n_real), torch.full((n_pairs,), cfg.pair_weight * n_real / n_pairs)])
        result[part + "_weights"] = weights / weights.mean()
        result[part + "_real"] = tuple(torch.tensor(a, dtype=torch.float32) for a in examples[0])
    return result


def train_final(cfg: FinalConfig, on_epoch=None):
    """Trains the final network. Returns (best model, history, examples)."""
    examples = load_examples(cfg)
    (X_train, y_train), (X_val, y_val) = examples["train"], examples["val"]
    torch.manual_seed(cfg.random_seed)
    model = FinalNet(X_train.shape[1] - 2, cfg.hidden_size)
    optimizer = torch.optim.Adam(model.parameters(), lr=cfg.learning_rate)
    loss_fn = nn.BCEWithLogitsLoss(weight=examples["train_weights"])
    val_loss_fn = nn.BCEWithLogitsLoss(weight=examples["val_weights"])

    history, best_loss, best_state, epochs_without_progress = [], float("inf"), None, 0
    for epoch in range(1, cfg.epochs + 1):
        optimizer.zero_grad()
        loss = loss_fn(model(X_train), y_train)   # few examples, so no batches are needed
        loss.backward()
        optimizer.step()

        with torch.no_grad():
            logits = model(X_val)
            val_loss = val_loss_fn(logits, y_val).item()
        accuracy = ((logits > 0) == (y_val > 0.5)).float().mean().item()
        history.append(EpochResult(epoch, cfg.learning_rate, loss.item(), val_loss, accuracy,
                                   float(roc_auc_score(y_val.numpy(), logits.numpy()))))
        if on_epoch:
            on_epoch(history[-1])

        if val_loss < best_loss:
            best_loss, epochs_without_progress = val_loss, 0
            best_state = {name: w.clone() for name, w in model.state_dict().items()}
        else:
            epochs_without_progress += 1
            if epochs_without_progress >= cfg.early_stopping_patience:
                break

    model.load_state_dict(best_state)
    return model, history, examples
