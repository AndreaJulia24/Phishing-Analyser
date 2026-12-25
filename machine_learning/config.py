"""All settings of a training run in one place."""
from dataclasses import dataclass, field, asdict
from typing import List, Tuple

ACTIVATIONS = ("relu", "leaky_relu", "tanh", "leaky_tanh", "sigmoid", "elu", "silu")
OPTIMIZERS = ("adam", "adamw", "sgd", "rmsprop")
LR_SCHEDULES = ("constant", "linear", "exponential", "cosine")
MODEL_TYPES = ("url", "email", "sms")

# Best settings found so far. Networks not listed here use the defaults of Config.
# The URL data is 10 times larger, so it can fill a larger network and use larger batches.
NETWORK_SETTINGS = {
    "url": dict(hidden_layers=[64, 32], batch_size=512, learning_rate=0.002, class_weight_power=0.5),
    "email": dict(batch_size=256, learning_rate=0.002, balance_lengths=True),
}

# Upper limits: the admin panel will set these values from the web later
MAX_LAYERS = 4
MAX_NEURONS = 64
MAX_EPOCHS = 500


@dataclass
class Config:
    # --- Data ---
    model_type: str = "url"            # url | email | sms
    val_split: float = 0.1             # validation share, taken from the training part
    test_split: float = 0.2            # test share, never used for training
    max_rows: int = 0                  # 0 = all rows; smaller value = faster trial run
    balance_classes: bool = True       # give the rarer class a larger weight

    class_weight_power: float = 1.0    # 1 = full balance; smaller = weaker weight, fewer false alarms
    balance_lengths: bool = False      # texts only: phishing and legit weigh the same among short texts too

    # --- Network ---
    hidden_layers: List[int] = field(default_factory=lambda: [32, 16])
    activation: str = "relu"

    # --- Training ---
    epochs: int = 200
    batch_size: int = 64
    optimizer: str = "adam"
    learning_rate: float = 0.001
    lr_schedule: str = "constant"
    lr_end: float = 0.0001             # final learning rate, unused with "constant"
    weight_decay: float = 0.0
    momentum: float = 0.9              # SGD only
    early_stopping_patience: int = 15  # 0 = off
    random_seed: int = 42

    def __post_init__(self):
        if self.model_type not in MODEL_TYPES:
            raise ValueError(f"model_type must be one of {MODEL_TYPES}")
        if not (0 < self.val_split < 0.5 and 0 < self.test_split < 0.5):
            raise ValueError("val_split and test_split must be between 0 and 0.5")
        if not (0 <= self.class_weight_power <= 1):
            raise ValueError("class_weight_power must be between 0 and 1")
        if self.balance_lengths and self.model_type == "url":
            raise ValueError("balance_lengths works only for texts")
        if self.max_rows < 0:
            raise ValueError("max_rows must be 0 (all rows) or positive")

        if not (1 <= len(self.hidden_layers) <= MAX_LAYERS):
            raise ValueError(f"hidden_layers must have 1-{MAX_LAYERS} layers")
        if any(not (1 <= n <= MAX_NEURONS) for n in self.hidden_layers):
            raise ValueError(f"each hidden layer must have 1-{MAX_NEURONS} neurons")
        if self.activation not in ACTIVATIONS:
            raise ValueError(f"activation must be one of {ACTIVATIONS}")

        if not (1 <= self.epochs <= MAX_EPOCHS):
            raise ValueError(f"epochs must be 1-{MAX_EPOCHS}")
        if self.batch_size < 1:
            raise ValueError("batch_size must be at least 1")
        if self.optimizer not in OPTIMIZERS:
            raise ValueError(f"optimizer must be one of {OPTIMIZERS}")
        if self.learning_rate <= 0 or self.lr_end <= 0:
            raise ValueError("learning_rate and lr_end must be positive")
        if self.lr_schedule not in LR_SCHEDULES:
            raise ValueError(f"lr_schedule must be one of {LR_SCHEDULES}")
        if self.weight_decay < 0 or not (0 <= self.momentum < 1):
            raise ValueError("weight_decay must be >= 0 and momentum must be in [0, 1)")
        if self.early_stopping_patience < 0:
            raise ValueError("early_stopping_patience must be 0 (off) or positive")

    def to_dict(self):
        return asdict(self)


@dataclass
class FinalConfig:
    """The final network, which combines the text score, the link score and the link features."""
    hidden_size: int = 16
    epochs: int = 1000
    learning_rate: float = 0.01
    early_stopping_patience: int = 50
    pairs: int = 4800                  # made-up text + link pairs per source (email, SMS)
    # Total weight of the made-up pairs compared to the real emails. Larger = catches more dangerous
    # links next to a harmless text, but gives more false alarms on real emails.
    pair_weight: float = 2.0
    val_split: float = 0.2
    random_seed: int = 42

    def __post_init__(self):
        if min(self.hidden_size, self.epochs, self.early_stopping_patience) < 1:
            raise ValueError("hidden_size, epochs and early_stopping_patience must be at least 1")
        if self.learning_rate <= 0:
            raise ValueError("learning_rate must be positive")
        if self.pair_weight <= 0:
            raise ValueError("pair_weight must be positive")
        if self.pairs * self.val_split < 6:
            raise ValueError("pairs is too small")
        if not (0 < self.val_split < 0.5):
            raise ValueError("val_split must be between 0 and 0.5")

    def to_dict(self):
        return asdict(self)


@dataclass
class SearchConfig:
    """Bayesian optimization: how long to search and between which values.

    Trials are compared on the validation set only, never on the test set.
    """
    # --- Search ---
    n_trials: int = 40                 # how many settings to try
    max_rows: int = 50000              # rows per trial, so the search stays fast
    epochs: int = 40                   # epochs per trial
    early_stopping_patience: int = 5
    random_seed: int = 42

    # --- Values to choose from ---
    n_layers: Tuple[int, int] = (1, 3)                        # min, max
    neurons: Tuple[int, ...] = (8, 16, 32, 64)
    activations: Tuple[str, ...] = ("relu", "tanh", "silu")
    optimizers: Tuple[str, ...] = ("adam", "adamw")
    batch_sizes: Tuple[int, ...] = (64, 128, 256, 512)
    learning_rate: Tuple[float, float] = (0.0001, 0.01)       # min, max (log scale)
    weight_decay: Tuple[float, float] = (0.000001, 0.01)      # min, max (log scale)

    def __post_init__(self):
        if self.n_trials < 1:
            raise ValueError("n_trials must be at least 1")
        for name in ("n_layers", "learning_rate", "weight_decay"):
            low, high = getattr(self, name)
            if not (0 < low <= high):
                raise ValueError(f"{name} must be (min, max) with 0 < min <= max")
        for name in ("neurons", "activations", "optimizers", "batch_sizes"):
            if not getattr(self, name):
                raise ValueError(f"{name} must not be empty")

        # Every value offered to the search must also be valid in Config
        common = dict(max_rows=self.max_rows, epochs=self.epochs,
                      early_stopping_patience=self.early_stopping_patience)
        for n in self.n_layers:
            for size in self.neurons:
                Config(hidden_layers=[size] * n, **common)
        for activation in self.activations:
            Config(activation=activation)
        for optimizer in self.optimizers:
            Config(optimizer=optimizer)
        for batch_size in self.batch_sizes:
            Config(batch_size=batch_size)
