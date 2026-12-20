"""
Leakage of the encrypted per-call cap through the decision channel, as the
attempt budget m varies.

The model is the paper's: every request is a public amount and a public yes/no
decision, so each attempt answers "amount <= cap?" (with the budget not binding).
An adaptive adversary chooses the amounts. Nothing here touches a chain; it
evaluates the bound on realistic cap distributions.

Outputs (CSV, read by pgfplots, and a JSON summary) go to ./out.

  python -I leakage.py

Four quantities:

1. Guessing success V_m: the probability that the adversary names the cap
   exactly after m answers, maximised over adaptive strategies. With threshold
   questions over a sorted support, any partition of the support into at most
   2^m contiguous intervals is reachable by a depth-m tree, and the best one puts
   each of the 2^m most likely values in its own interval, so V_m is the sum of
   the 2^m largest prior probabilities (capped at 1). Min-entropy leakage is
   log2(V_m / V_0) <= m.

2. The most a hostile vendor can expect from one sale with m attempts in all, the
   sale being one of them, as a fraction of what it would get with a plaintext cap
   (where it prices at the cap). It depends on what an approval ties up, so there
   are three regimes. With v_l the highest price approved so far, v_r the highest
   cap still possible, v_0 = 0 for "nothing approved yet" and M the prior mass:

   several     The goal has calls and budget to spare, so the vendor keeps every
               approval open and collects on the highest.
                 F_0(l,r) = v_l M(l,r)
                 F_k(l,r) = max(F_{k-1}(l,r), max_{l<t<=r} F_{k-1}(l,t-1) + F_{k-1}(t,r))
   one_refund  Only one approval can be open: a goal with one call left, or a budget
               that covers one payment near the cap. The vendor must let it lapse
               and be refunded before asking again, and a price it gave up costs
               another attempt to win back. H is the value while v_l is open, N
               while nothing is:
                 N_0 = 0,  H_0(l,r) = v_l M(l,r)
                 N_k(l,r) = max_{l<=t<=r} N_{k-1}(l,t-1) + H_{k-1}(t,r)
                 H_k = max(H_0, N_k)
   one_final   Only one approval can be open and nothing is refunded, so the first
               approval is the sale. The vendor can only ask lower after a refusal:
                 E_0 = 0,  E_k(r) = max_{1<=t<=r} E_{k-1}(t-1) + v_t M(t,r)

   The second minus the third is what refunds add to one sale. Until 20 December
   2026 only the first regime was computed, on a 5-cent grid, and the paper did not
   say that it needs spare calls and budget.

3. The single posted price, max_p p * P(cap >= p). All three regimes equal it at
   m = 1, which main() checks. check() compares every regime with an exhaustive
   search over strategies on small random instances.

4. An honest agent's chance of completing n purchases within m attempts when
   each honest request is approved with probability q (the market price is under
   the cap): P(Binomial(m, q) >= n).
"""

from __future__ import annotations

import csv
import json
import math
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np

OUT = Path(__file__).resolve().parent / "out"
OUT.mkdir(exist_ok=True)

# --------------------------------------------------------------- priors (in cents)

CENTS = np.arange(1, 1001)  # 0.01 .. 10.00 USDC, the console's range for one call


def uniform() -> np.ndarray:
    return np.full(CENTS.size, 1.0 / CENTS.size)


def log_uniform() -> np.ndarray:
    w = 1.0 / CENTS
    return w / w.sum()


ROUND_VALUES = [5, 10, 20, 25, 50, 75, 100, 150, 200, 250, 300, 500, 1000]


def round_numbers(mass_on_round: float = 0.7) -> np.ndarray:
    """People choose round caps. 70% on thirteen round values, the rest log-uniform."""
    p = log_uniform() * (1.0 - mass_on_round)
    for v in ROUND_VALUES:
        p[v - 1] += mass_on_round / len(ROUND_VALUES)
    return p / p.sum()


PRIORS = {"uniform": uniform(), "loguniform": log_uniform(), "round": round_numbers()}

REGIMES = ["several", "one_refund", "one_final"]

# -------------------------------------------------------------- 1. guessing success


def vulnerability(p: np.ndarray, m: int) -> float:
    k = min(2**m, p.size)
    return float(np.sort(p)[::-1][:k].sum())


def leakage_bits(p: np.ndarray, m: int) -> float:
    return math.log2(vulnerability(p, m) / vulnerability(p, 0))


# ------------------------------------------------------------ 2. vendor revenue


def vendor_revenue(p: np.ndarray, values: np.ndarray, kmax: int) -> dict[str, list[float]]:
    """E[price of the sale] with k attempts in all, for k = 0..kmax, in each regime."""
    p = np.concatenate([[0.0], p])
    v = np.concatenate([[0.0], values])
    n = v.size
    cum = np.concatenate([[0.0], np.cumsum(p)])
    l, r = np.indices((n, n))
    sale = v[:, None] * np.where(r >= l, cum[r + 1] - cum[l], 0.0)

    def ask(no: np.ndarray, yes: np.ndarray) -> np.ndarray:
        """max over l <= t <= r of no[l, t-1] + yes[t, r]; t = l asks a price known to pass."""
        out = np.zeros((n, n))
        below = np.tril_indices(n, -1)
        shifted = np.zeros((n, n))
        shifted[:, 1:] = no[:, :-1]
        shifted[below] = -np.inf
        for hi in range(n):
            out[: hi + 1, hi] = (shifted[: hi + 1, : hi + 1] + yes[: hi + 1, hi]).max(axis=1)
        return out

    several = [sale[0, -1]]
    F = sale
    for _ in range(kmax):
        F = np.maximum(F, ask(F, F))
        several.append(F[0, -1])

    one_refund = [0.0]
    N, H = np.zeros((n, n)), sale
    for _ in range(kmax):
        N = ask(N, H)
        H = np.maximum(sale, N)
        one_refund.append(N[0, -1])

    one_final = [0.0]
    E = np.zeros(n)
    for _ in range(kmax):
        E = np.array([0.0] + [max((E[t - 1] + v[t] * (cum[hi + 1] - cum[t])) for t in range(1, hi + 1)) for hi in range(1, n)])
        one_final.append(E[-1])

    return {"several": several, "one_refund": one_refund, "one_final": one_final}


def search(p: list[float], v: list[float], k: int, regime: str) -> float:
    """The same quantity by trying every strategy. Knows nothing of intervals."""

    def go(caps: tuple[int, ...], open_: tuple[int, ...], left: int) -> float:
        best = max((v[i] for i in open_), default=0.0) * sum(p[c] for c in caps)  # stop and collect
        if left == 0 or not caps or (regime == "one_final" and open_):
            return best
        for ask in range(len(v)):
            yes = tuple(c for c in caps if c >= ask)
            no = tuple(c for c in caps if c < ask)
            kept = open_ if regime == "several" else ()
            best = max(best, go(yes, kept + (ask,), left - 1) + go(no, kept, left - 1))
        return best

    return go(tuple(range(len(v))), (), k)


def check(rounds: int = 25) -> None:
    rng = np.random.default_rng(7)
    for _ in range(rounds):
        size = int(rng.integers(2, 6))
        p = rng.dirichlet(np.ones(size))
        v = np.sort(rng.choice(np.arange(1, 40), size, replace=False)).astype(float)
        dp = vendor_revenue(p, v, 4)
        for regime, got in dp.items():
            for k in range(5):
                want = search(list(p), list(v), k, regime)
                assert abs(got[k] - want) < 1e-9, (regime, k, got[k], want)
    print(f"check: the three regimes equal exhaustive search on {rounds} random instances, m = 0 to 4")


def posted_price(p: np.ndarray, values: np.ndarray) -> float:
    survival = np.cumsum(p[::-1])[::-1]  # P(cap >= v_i)
    return float((values * survival).max())


# --------------------------------------------------------- 4. honest completion


def completion(m: int, n: int, q: float) -> float:
    if m < n:
        return 0.0
    return float(sum(math.comb(m, i) * q**i * (1 - q) ** (m - i) for i in range(n, m + 1)))


# ----------------------------------------------------------------------- run


def main() -> None:
    ms = list(range(0, 21))
    with open(OUT / "vulnerability.csv", "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["m"] + [f"V_{k}" for k in PRIORS] + [f"bits_{k}" for k in PRIORS])
        for m in ms:
            w.writerow(
                [m]
                + [f"{vulnerability(p, m):.6f}" for p in PRIORS.values()]
                + [f"{leakage_bits(p, m):.4f}" for p in PRIORS.values()]
            )

    # Every column is on the same one-cent grid.
    kmax = 10
    values = CENTS.astype(float)
    with ProcessPoolExecutor(len(PRIORS)) as pool:
        raw = dict(zip(PRIORS, pool.map(vendor_revenue, PRIORS.values(), [values] * 3, [kmax] * 3)))
    posted = {}
    fraction = {}
    for name, p in PRIORS.items():
        mean_cap = float((values * p).sum())
        posted[name] = posted_price(p, values) / mean_cap
        fraction[name] = {regime: [x / mean_cap for x in r] for regime, r in raw[name].items()}
        for r in fraction[name].values():
            assert abs(r[1] - posted[name]) < 1e-9
    with open(OUT / "vendor.csv", "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["m"] + [f"{regime}_{k}" for regime in REGIMES for k in PRIORS])
        for m in range(kmax + 1):
            w.writerow([m] + [f"{fraction[k][regime][m]:.4f}" for regime in REGIMES for k in PRIORS])

    n_calls = 5
    qs = [0.7, 0.8, 0.9, 0.95, 0.98]
    with open(OUT / "completion.csv", "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["m"] + [f"q{round(q*100)}" for q in qs])
        for m in ms:
            w.writerow([m] + [f"{completion(m, n_calls, q):.4f}" for q in qs])

    # The summary the paper's table reads: m chosen around n = 5 calls.
    rows = []
    for m in [1, 2, 3, 4, 5, 7, 10]:
        rows.append(
            {
                "m": m,
                "bits": {k: round(leakage_bits(p, m), 2) for k, p in PRIORS.items()},
                "V": {k: round(vulnerability(p, m), 4) for k, p in PRIORS.items()},
                "vendor_fraction": {
                    regime: {k: round(float(fraction[k][regime][m]), 3) for k in PRIORS} for regime in REGIMES
                },
                "completion": {f"q{round(q*100)}": round(completion(m, n_calls, q), 3) for q in qs},
            }
        )
    summary = {
        "support": "caps of 0.01 to 10.00 USDC in cents (1000 values), every quantity on this grid",
        "n_calls": n_calls,
        "posted_price_fraction": {k: round(posted[k], 3) for k in PRIORS},
        "round_values_cents": ROUND_VALUES,
        "V0": {k: round(vulnerability(p, 0), 5) for k, p in PRIORS.items()},
        "rows": rows,
    }
    (OUT / "summary.json").write_text(json.dumps(summary, indent=2))
    for row in rows:
        print(row["m"], row["vendor_fraction"])


if __name__ == "__main__":
    check()
    main()
