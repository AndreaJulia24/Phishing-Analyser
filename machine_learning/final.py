"""The final network: combines the text score and the link score of one message.

    email or SMS network -> text score \
                                        -> final network -> phishing / legit
    URL network          -> link score /

It is only needed when a message contains a link. With several links, the most dangerous one counts.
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


def _pair(texts, links, n, rng):
    """Joins random messages with random links. Phishing = the text or the link is phishing.

    Half of the pairs are legit. The other half is split between the three phishing cases.
    """
    def pick(rows, label, count):
        return rng.choice(rows.loc[rows["label"] == label, "score"].to_numpy(), count)

    X, y = [], []
    for text_label, link_label, count in [(0, 0, n // 2), (1, 0, n // 6), (0, 1, n // 6), (1, 1, n // 6)]:
        X.append(np.column_stack([pick(texts, text_label, count), pick(links, link_label, count)]))
        y.append(np.full(count, max(text_label, link_label)))
    return np.concatenate(X), np.concatenate(y)


def load_examples(cfg):
    """Returns the train and validation examples: (text score, link score) -> label.

    Only rows from the validation part of the three networks are used. They did not learn from
    these, so their scores are as uncertain here as on new messages. The test part stays unused.
    """
    parts = {"train": {}, "val": {}}
    for name in ("url", "email", "sms"):
        network = load_network(name)
        _, rows, _ = load_frames(network[1])
        rows = rows.assign(score=_scores(network, rows))
        parts["train"][name], parts["val"][name] = train_test_split(
            rows, test_size=cfg.val_split, stratify=rows["label"], random_state=cfg.random_seed)
        if name == "url":
            links = pd.read_csv(LINKS_FILE)
            links["link_score"] = _scores(network, links)
            worst_link = links.groupby("email_row")["link_score"].max()

    rng = np.random.default_rng(cfg.random_seed)
    result = {}
    for part, rows in parts.items():
        n = cfg.pairs if part == "train" else int(cfg.pairs * cfg.val_split)
        # 1) real emails with their own links
        real = rows["email"].join(worst_link, how="inner")
        examples = [(real[["score", "link_score"]].to_numpy(), real["label"].to_numpy())]
        # 2) made-up pairs: real SMS almost never contain a link, and in the real emails
        #    a dangerous link next to a harmless text is too rare to learn from
        for source in ("email", "sms"):
            examples.append(_pair(rows[source], rows["url"], n, rng))
        result[part] = (torch.tensor(np.concatenate([X for X, _ in examples]), dtype=torch.float32),
                        torch.tensor(np.concatenate([y for _, y in examples]), dtype=torch.float32))
        result[part + "_real"] = tuple(torch.tensor(a, dtype=torch.float32) for a in examples[0])
    return result


def train_final(cfg: FinalConfig, on_epoch=None):
    """Trains the final network. Returns (best model, history, examples)."""
    examples = load_examples(cfg)
    (X_train, y_train), (X_val, y_val) = examples["train"], examples["val"]
    torch.manual_seed(cfg.random_seed)
    model = FinalNet(cfg.hidden_size)
    optimizer = torch.optim.Adam(model.parameters(), lr=cfg.learning_rate)
    loss_fn = nn.BCEWithLogitsLoss()

    history, best_loss, best_state, epochs_without_progress = [], float("inf"), None, 0
    for epoch in range(1, cfg.epochs + 1):
        optimizer.zero_grad()
        loss = loss_fn(model(X_train), y_train)   # few examples, so no batches are needed
        loss.backward()
        optimizer.step()

        with torch.no_grad():
            logits = model(X_val)
            val_loss = loss_fn(logits, y_val).item()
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
