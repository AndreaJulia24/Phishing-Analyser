"""Loads the feature CSV and splits it into train / validation / test parts."""
from pathlib import Path

import pandas as pd
import torch
from sklearn.model_selection import train_test_split

DATA_DIR = Path(__file__).parent / "data" / "processed"
FILES = {"url": "urls_features.csv", "email": "emails_features.csv", "sms": "sms_features.csv"}
NOT_FEATURES = ("rule_score", "label")
# The SMS network must not see whether there is a link: in the SMS data all 19 messages with
# a link are spam, so it called even a harmless message with a good link 100% phishing.
# (T14 also shows whether there is a link.) There the link is judged by the URL network and the final network. (The emails have
# plenty of links in both classes, so the email network can use it.)
LEFT_OUT = {"sms": ("T9_van_link", "T14_ismeretlen_link")}


def load_frames(cfg):
    """Returns the train / validation / test rows as tables. The index is the row number in the CSV."""
    path = DATA_DIR / FILES[cfg.model_type]
    if not path.exists():
        raise FileNotFoundError(
            f"{path} not found. Run: node server/scripts/extract_features.js {cfg.model_type}")

    df = pd.read_csv(path)
    if cfg.max_rows and len(df) > cfg.max_rows:
        df = df.sample(cfg.max_rows, random_state=cfg.random_seed)

    # stratify: every part gets the same phishing / legit ratio
    # 1) set the test part aside  2) take the validation part from the rest
    rest, test = train_test_split(
        df, test_size=cfg.test_split, stratify=df["label"], random_state=cfg.random_seed)
    train, val = train_test_split(
        rest, test_size=cfg.val_split, stratify=rest["label"], random_state=cfg.random_seed)
    return train, val, test


def load_splits(cfg):
    """Returns the feature names and three (X, y, rule_score) parts.

    rule_score is not an input of the network. It is only kept so that the
    rule-based score and the network can be compared on the same rows.
    """
    train, val, test = load_frames(cfg)
    feature_names = [c for c in train.columns if c not in NOT_FEATURES + LEFT_OUT.get(cfg.model_type, ())]

    def to_part(part):
        X = torch.tensor(part[feature_names].to_numpy("float32"))
        y = torch.tensor(part["label"].to_numpy("float32"))
        return X, y, part["rule_score"].to_numpy("float32")

    return {
        "feature_names": feature_names,
        "train": to_part(train),
        "val": to_part(val),
        "test": to_part(test),
    }
