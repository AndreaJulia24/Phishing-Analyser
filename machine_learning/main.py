"""Trains the networks from the command line.

    python main.py                  all three networks at the same time
    python main.py --type url       only one of them
    python main.py --type email --hidden-layers 32 16 --activation relu --epochs 200
"""
import argparse
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import matplotlib
matplotlib.use("Agg")   # draw to a file, no window
import matplotlib.pyplot as plt
import torch

from config import ACTIVATIONS, MODEL_TYPES, NETWORK_SETTINGS, OPTIMIZERS, Config
from train import train

RESULTS_DIR = Path(__file__).parent / "results"
MODELS_DIR = Path(__file__).parent / "models"


def parse_configs():
    """One Config per network to train."""
    p = argparse.ArgumentParser(description="Train the phishing networks")
    p.add_argument("--type", choices=MODEL_TYPES, help="leave it out to train all three")
    p.add_argument("--hidden-layers", type=int, nargs="+")
    p.add_argument("--activation", choices=ACTIVATIONS)
    p.add_argument("--epochs", type=int)
    p.add_argument("--batch-size", type=int)
    p.add_argument("--optimizer", choices=OPTIMIZERS)
    p.add_argument("--learning-rate", type=float)
    p.add_argument("--max-rows", type=int, help="0 = all rows")
    a = p.parse_args()
    typed = {name: value for name, value in vars(a).items() if name != "type" and value is not None}
    types = [a.type] if a.type else MODEL_TYPES
    try:
        # Later ones win: Config defaults < NETWORK_SETTINGS < what was typed in
        return [Config(**{"model_type": t, **NETWORK_SETTINGS.get(t, {}), **typed}) for t in types]
    except ValueError as err:
        p.error(str(err))


def print_epoch(name, r):
    # The name shows which network the line belongs to, because their lines print mixed together
    print(f"[{name:5}] epoch {r.epoch:3d}  train_loss {r.train_loss:.4f}  val_loss {r.val_loss:.4f}  "
          f"val_accuracy {r.val_accuracy:.3f}  val_auc {r.val_auc:.3f}", flush=True)


def plot_loss(history, best, path, title):
    epochs = [r.epoch for r in history]
    fig, ax = plt.subplots(figsize=(8, 4.5))
    ax.plot(epochs, [r.train_loss for r in history], color="#257de0", linewidth=2, label="Train loss")
    ax.plot(epochs, [r.val_loss for r in history], color="#f47230", linewidth=2, label="Validation loss")
    ax.axvline(best.epoch, color="#666666", linewidth=1, linestyle="--",
               label=f"Best epoch ({best.epoch})")
    ax.set_title(title, loc="left", color="#191919")
    ax.set_xlabel("Epoch", color="#666666")
    ax.set_ylabel("Loss", color="#666666")
    ax.xaxis.get_major_locator().set_params(integer=True)
    ax.tick_params(colors="#666666", length=0)
    ax.grid(axis="y", color="#e7e7e7", linewidth=0.8)
    ax.spines[:].set_visible(False)
    ax.legend(frameon=False, labelcolor="#666666")
    fig.savefig(path, dpi=150, bbox_inches="tight")
    plt.close(fig)


def train_and_save(cfg):
    """Runs in its own process. Returns the summary to print at the end."""
    torch.set_num_threads(1)   # the networks are small, more threads would not make them faster
    name = cfg.model_type

    model, history, splits = train(cfg, on_epoch=lambda r: print_epoch(name, r))
    best = min(history, key=lambda r: r.val_loss)
    RESULTS_DIR.mkdir(exist_ok=True)
    MODELS_DIR.mkdir(exist_ok=True)
    plot_path = RESULTS_DIR / f"{name}_loss.png"
    model_path = MODELS_DIR / f"{name}.pt"
    plot_loss(history, best, plot_path, f"Loss per epoch: {name} network")
    torch.save({"config": cfg.to_dict(), "feature_names": splits["feature_names"],
                "state": model.state_dict()}, model_path)

    return (f"\n=== {name} network: best epoch {best.epoch} of {len(history)} ===\n"
            f"val_loss {best.val_loss:.4f}  val_accuracy {best.val_accuracy:.3f}  val_auc {best.val_auc:.3f}\n"
            f"Saved: {plot_path}\nSaved: {model_path}")


def main():
    configs = parse_configs()
    # Every network gets its own process. Python threads would have to wait for each other.
    with ProcessPoolExecutor(max_workers=len(configs)) as pool:
        for summary in list(pool.map(train_and_save, configs)):
            print(summary)


if __name__ == "__main__":
    main()
