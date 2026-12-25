"""Trains the networks from the command line.

    python main.py                  the three networks at the same time, then the final network
    python main.py --type url       only one of them
    python main.py --type final     only the final network (it needs the other three)
    python main.py --type email --hidden-layers 32 16 --activation relu --epochs 200
"""
import argparse
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import matplotlib
matplotlib.use("Agg")   # draw to a file, no window
import matplotlib.pyplot as plt
import torch

from config import ACTIVATIONS, MODEL_TYPES, NETWORK_SETTINGS, OPTIMIZERS, Config, FinalConfig
from final import MODELS_DIR, train_final
from train import train

RESULTS_DIR = Path(__file__).parent / "results"


def parse_configs():
    """One Config per network to train, and whether to train the final network after them."""
    p = argparse.ArgumentParser(description="Train the phishing networks")
    p.add_argument("--type", choices=(*MODEL_TYPES, "final"), help="leave it out to train all of them")
    p.add_argument("--hidden-layers", type=int, nargs="+")
    p.add_argument("--activation", choices=ACTIVATIONS)
    p.add_argument("--epochs", type=int)
    p.add_argument("--batch-size", type=int)
    p.add_argument("--optimizer", choices=OPTIMIZERS)
    p.add_argument("--learning-rate", type=float)
    p.add_argument("--max-rows", type=int, help="0 = all rows")
    a = p.parse_args()
    typed = {name: value for name, value in vars(a).items() if name != "type" and value is not None}
    if a.type == "final":
        if typed:
            p.error("the settings of the final network are in config.py (FinalConfig)")
        return [], True
    types = [a.type] if a.type else MODEL_TYPES
    try:
        # Later ones win: Config defaults < NETWORK_SETTINGS < what was typed in
        return [Config(**{"model_type": t, **NETWORK_SETTINGS.get(t, {}), **typed}) for t in types], not a.type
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


def train_and_save_final():
    cfg = FinalConfig()
    model, history, examples = train_final(
        cfg, on_epoch=lambda r: print_epoch("final", r) if r.epoch % 25 == 0 else None)
    best = min(history, key=lambda r: r.val_loss)
    RESULTS_DIR.mkdir(exist_ok=True)
    plot_path = RESULTS_DIR / "final_loss.png"
    
    model_path = MODELS_DIR / "final.pt"
    plot_loss(history, best, plot_path, "Loss per epoch: final network")
    torch.save({"config": cfg.to_dict(), "link_features": examples["link_features"],
                "state": model.state_dict()}, model_path)

    X, y = examples["val_real"]
    accuracy = ((model.predict_proba(X) > 0.5) == (y > 0.5)).float().mean().item()
    text_only = ((X[:, 0] > 0) == (y > 0.5)).float().mean().item()
    print(f"\n=== final network: best epoch {best.epoch} of {len(history)} ===\n"
          f"val_loss {best.val_loss:.4f}  val_accuracy {best.val_accuracy:.3f}  val_auc {best.val_auc:.3f}\n"
          f"Real emails only ({len(y)}): accuracy {accuracy:.3f} (email network alone: {text_only:.3f})\n"
          f"Saved: {plot_path}\nSaved: {model_path}")


def main():
    configs, with_final = parse_configs()
    # Every network gets its own process. Python threads would have to wait for each other.
    if configs:
        with ProcessPoolExecutor(max_workers=len(configs)) as pool:
            for summary in list(pool.map(train_and_save, configs)):
                print(summary)
    if with_final:
        train_and_save_final()


if __name__ == "__main__":
    main()
