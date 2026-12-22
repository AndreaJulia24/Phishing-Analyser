"""The neural network: features in, one phishing score out."""
import torch
from torch import nn


class LeakyTanh(nn.Module):
    """tanh(x) + 0.01 * x: like tanh, but the gradient never drops to zero for large inputs."""

    def forward(self, x):
        return torch.tanh(x) + 0.01 * x


_ACTIVATIONS = {
    "relu": nn.ReLU,
    "leaky_relu": nn.LeakyReLU,     # negative slope: 0.01 (PyTorch default)
    "tanh": nn.Tanh,
    "leaky_tanh": LeakyTanh,
    "sigmoid": nn.Sigmoid,
    "elu": nn.ELU,                  # alpha = 1.0
    "silu": nn.SiLU,
}


class PhishingNet(nn.Module):
    """n_features inputs -> hidden layers -> 1 output (phishing logit)."""

    def __init__(self, n_features: int, hidden_layers, activation: str):
        super().__init__()
        sizes = [n_features, *hidden_layers]
        layers = []
        for n_in, n_out in zip(sizes[:-1], sizes[1:]):
            layers += [nn.Linear(n_in, n_out), _ACTIVATIONS[activation]()]
        layers.append(nn.Linear(sizes[-1], 1))
        self.net = nn.Sequential(*layers)

    def forward(self, x):
        # Raw logit, shape (batch,). The loss function applies the sigmoid during training.
        return self.net(x).squeeze(-1)

    @torch.no_grad()
    def predict_proba(self, x):
        """Phishing probability between 0 and 1."""
        return torch.sigmoid(self(x))
