"""Training loop: the network learns from the train part, the validation part decides when to stop."""
import math
from dataclasses import dataclass

import numpy as np
import torch
from sklearn.metrics import roc_auc_score
from torch import nn

from config import Config
from data import load_splits
from model import PhishingNet


@dataclass
class EpochResult:
    epoch: int
    lr: float
    train_loss: float
    val_loss: float
    val_accuracy: float
    val_auc: float        # 0.5 = guessing, 1.0 = perfect ranking


def _make_optimizer(model, cfg):
    common = dict(lr=cfg.learning_rate, weight_decay=cfg.weight_decay)
    if cfg.optimizer == "adam":
        return torch.optim.Adam(model.parameters(), **common)
    if cfg.optimizer == "adamw":
        return torch.optim.AdamW(model.parameters(), **common)
    if cfg.optimizer == "sgd":
        return torch.optim.SGD(model.parameters(), momentum=cfg.momentum, **common)
    return torch.optim.RMSprop(model.parameters(), **common)


def _lr_at(epoch, cfg):
    """Learning rate of an epoch: from learning_rate (first epoch) to lr_end (last epoch)."""
    if cfg.lr_schedule == "constant" or cfg.epochs == 1:
        return cfg.learning_rate
    progress = (epoch - 1) / (cfg.epochs - 1)
    start, end = cfg.learning_rate, cfg.lr_end
    if cfg.lr_schedule == "linear":
        return start + (end - start) * progress
    if cfg.lr_schedule == "exponential":
        return start * (end / start) ** progress
    return end + (start - end) * 0.5 * (1 + math.cos(math.pi * progress))   # cosine


# Limits between the length groups: 150, 300, 600 and 1200 characters.
# T1 grows from 0 to 1 until 300 characters, then T13 grows from 0 to 1 until 3000.
LENGTH_LIMITS = (0.4, 1.0, 300 / 2700, 900 / 2700)
MAX_WEIGHT = 8.0


def _length_weights(X, y, feature_names):
    """One weight per email, so that phishing and legit count the same in every length group.

    In the data 9 out of 10 short emails are phishing. Without the weights the network
    learned "short = phishing" and marked even a harmless "Lunch tomorrow?" as phishing.
    The groups are also split by whether there is a link.
    """
    X, y = X.numpy(), y.numpy()
    t1, t9, t13 = (X[:, feature_names.index(n)] for n in ("T1_hossz", "T9_van_link", "T13_hosszu_szoveg"))
    a, b, c, d = LENGTH_LIMITS
    group = ((t1 > a).astype(int) + (t1 >= b) + (t13 > c) + (t13 > d)) * 2 + (t9 > 0.5)
    weights = np.ones(len(y), dtype="float32")
    for g in np.unique(group):
        for label in (0, 1):
            rows = (group == g) & (y == label)
            # Limited, so that a few rare emails cannot decide everything
            weights[rows] = min((group == g).sum() / 2 / max(rows.sum(), 1), MAX_WEIGHT)
    return torch.tensor(weights / weights.mean())


def _train_one_epoch(model, optimizer, loss_fn, X, y, batch_size, weights=None):
    model.train()
    order = torch.randperm(len(X))              # new random order in every epoch
    total = 0.0
    for batch in order.split(batch_size):
        optimizer.zero_grad()
        if weights is None:
            loss = loss_fn(model(X[batch]), y[batch])   # 1) guess  2) how wrong was it?
        else:
            loss = nn.functional.binary_cross_entropy_with_logits(model(X[batch]), y[batch], weights[batch])
        loss.backward()                             # 3) backpropagation
        optimizer.step()                            # 4) adjust the weights a little
        total += loss.item() * len(batch)
    return total / len(X)


@torch.no_grad()
def _validate(model, loss_fn, X, y):
    model.eval()
    logits = model(X)
    accuracy = ((logits > 0) == (y > 0.5)).float().mean().item()   # logit > 0 means probability > 0.5
    return loss_fn(logits, y).item(), accuracy, float(roc_auc_score(y.numpy(), logits.numpy()))


def train(cfg: Config, on_epoch=None, should_stop=None):
    """Trains one network. Returns (best model, history, splits). The test part is not used here.

    on_epoch(result) is called after every epoch (live chart), should_stop() can end the training.
    """
    torch.manual_seed(cfg.random_seed)
    splits = load_splits(cfg)
    X_train, y_train, _ = splits["train"]
    X_val, y_val, _ = splits["val"]

    model = PhishingNet(X_train.shape[1], cfg.hidden_layers, cfg.activation)
    optimizer = _make_optimizer(model, cfg)

    # With fewer phishing rows, missing one of them costs more
    n_phishing = float(y_train.sum())
    n_legit = len(y_train) - n_phishing
    pos_weight = torch.tensor((n_legit / n_phishing) ** cfg.class_weight_power) if cfg.balance_classes else None
    loss_fn = nn.BCEWithLogitsLoss(pos_weight=pos_weight)

    # The length weights already make the two classes equal, so pos_weight is not needed next to them
    weights = None
    if cfg.balance_lengths:
        weights = _length_weights(X_train, y_train, splits["feature_names"])
        loss_fn = nn.BCEWithLogitsLoss()

    history = []
    best_loss, best_state, epochs_without_progress = float("inf"), None, 0

    for epoch in range(1, cfg.epochs + 1):
        if should_stop and should_stop():
            break
        lr = _lr_at(epoch, cfg)
        for group in optimizer.param_groups:
            group["lr"] = lr

        train_loss = _train_one_epoch(model, optimizer, loss_fn, X_train, y_train, cfg.batch_size, weights)
        result = EpochResult(epoch, lr, train_loss, *_validate(model, loss_fn, X_val, y_val))
        history.append(result)
        if on_epoch:
            on_epoch(result)

        # Early stopping: keep the best weights, stop when validation no longer improves
        if result.val_loss < best_loss:
            best_loss, epochs_without_progress = result.val_loss, 0
            best_state = {name: w.clone() for name, w in model.state_dict().items()}
        else:
            epochs_without_progress += 1
            if cfg.early_stopping_patience and epochs_without_progress >= cfg.early_stopping_patience:
                break

    if best_state:
        model.load_state_dict(best_state)
    return model, history, splits
