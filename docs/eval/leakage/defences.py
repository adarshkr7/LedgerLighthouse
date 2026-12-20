"""
Can randomness protect a spending limit that the seller already knows?

  python -I defences.py        (about a minute; writes out/defences.json and .csv)

Worst case for the user: the seller knows the user's real limit L, for instance because it
has dealt with this user before. L is 1 here and every price is a share of it. The vault
compares a request with a secret threshold u <= 1 and not with L, so the spending bound
still holds. An honest agent meets m offers with prices x = L * X, X independent with
distribution function G, and buys up to n of them. A defence is judged by two numbers:

  honest   the expected share of the n purchases an honest agent completes
  seller   the most a hostile seller can expect to collect over the goal, as a share of nL,
           when the agent is under its control and it makes every sale

Defences:
  public        publish a lower cap a. The seller charges a and sells n times.
  per_goal      one secret threshold for the goal, m = n. The seller learns as it sells. The
                distribution of thresholds is the best one there is (so menus of caps, which
                are distributions on a few points, can do no better): a linear program over
                distributions, with the seller's best responses added as constraints until
                the program's value (a lower bound) meets the seller's value (an upper bound).
  per_request   a fresh threshold for every request, m = n. An answer says nothing about the
                next threshold, so the seller posts the best single price. If it can expect
                at most f from any price, then P(u >= t) <= f/t, and P(u >= t) = min(1, f/t)
                meets that bound at every t at once. So for every distribution of honest
                prices the best rule is:

                    up to f, approve; above f and up to L, approve with probability f/a.

                Over a goal the seller expects at most m f, whatever it knows and however it
                adapts, because each request is worth at most f. check() confirms the rule
                against a linear program over all distributions of thresholds.
  more_attempts the same draws with m = 2n. The seller can be refused n times and still make
                every sale, so the attempts must be limited as well as the approvals random.

  budget        publish everything, keep the cap at L and publish a tight budget b for the goal.
                A purchase is approved while it fits in what is left. The seller collects b.
                With one purchase this is the same as a lower public cap. Added after a review
                pointed out that leaving the budget out made the random rule look better than it is.

all_sales() returns to a secret fixed cap that the seller does not know, and gives the most it
can expect over the goal with m = n = 5 when it makes every sale. leakage.py has the most it can
expect from one sale.

Except in `budget`, the budget is taken not to bind. `honest` counts purchases; `all_five` is the
share of goals in which every purchase is approved. retries() lets an honest agent repeat a refused
purchase while it has attempts left. check() compares the seller's value with a search over all
strategies, and with simulation.
"""

from __future__ import annotations

import csv
import json
import math
import sys
from concurrent.futures import ProcessPoolExecutor
from functools import lru_cache
from pathlib import Path

import numpy as np
from scipy.optimize import linprog

OUT = Path(__file__).resolve().parent / "out"
N = 100
V = np.arange(1, N + 1) / N

# Honest prices as a share of the real limit, by distribution function.
PRICES = {
    "uniform": lambda x: x,  # any share equally likely
    "near": lambda x: x**2,  # prices close to the limit are more common
    "below": lambda x: 1 - (1 - x) ** 2,  # prices well under it are more common
}
TARGETS = {
    "uniform": [0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95, 0.98],
    "near": [0.7, 0.8, 0.9],
    "below": [0.7, 0.8, 0.9],
}


# ------------------------------------------------------------ the seller's best response


def sell_all(p: np.ndarray, v: np.ndarray, n: int) -> tuple[float, np.ndarray]:
    """One threshold for the goal, n attempts and n calls. Every approval is collected,
    since giving one up cannot win back the attempt. Returns the seller's best expected
    total and, for its strategy, the total it collects at each threshold."""
    size = v.size
    cum = np.concatenate([[0.0], np.cumsum(p)])
    # State (l, r): the threshold is one of v[l:r]. T[k][l, r] is the value with k attempts.
    T = np.zeros((size + 1, size + 1))
    best = []
    for _ in range(n):
        new = np.zeros_like(T)
        arg = np.zeros((size + 1, size + 1), dtype=int)
        for r in range(1, size + 1):
            # ask v[t], l <= t < r: approved when the threshold is in v[t:r]
            yes = v[:r] * (cum[r] - cum[:r]) + T[np.arange(r), r]
            total = T[:r, :r] + yes[None, :]
            total[np.tril_indices(r, -1)] = -np.inf
            arg[:r, r] = total.argmax(axis=1)
            new[:r, r] = total.max(axis=1)
        T = new
        best.append(arg)
    take = np.zeros(size)
    for c in range(size):
        l, r = 0, size
        for k in range(n - 1, -1, -1):
            t = int(best[k][l, r])
            if c >= t:
                take[c] += v[t]
                l = t
            else:
                r = t
            if l >= r:
                break
    return float(T[0, size]), take


def sell_all_fresh(p: np.ndarray, v: np.ndarray, m: int, n: int) -> float:
    """A fresh threshold for each of m requests, n calls."""
    survive = np.cumsum(p[::-1])[::-1]
    W = np.zeros((m + 1, n + 1))
    for k in range(1, m + 1):
        for j in range(1, n + 1):
            W[k, j] = (survive * (v + W[k - 1, j - 1]) + (1 - survive) * W[k - 1, j]).max()
    return float(W[m, n])


# ------------------------------------------------------------------ the best thresholds


def best_per_request(G: np.ndarray, q: float) -> tuple[float, np.ndarray]:
    """min over p of max_t v_t P(u >= v_t), with E[G(u)] >= q."""
    A = np.hstack([np.triu(np.ones((N, N))) * V[:, None], -np.ones((N, 1))])
    A = np.vstack([A, np.concatenate([-G, [0.0]])])
    b = np.concatenate([np.zeros(N), [-q]])
    r = linprog(np.r_[np.zeros(N), 1.0], A_ub=A, b_ub=b, A_eq=[np.r_[np.ones(N), 0.0]], b_eq=[1.0], method="highs")
    assert r.status == 0, r.message
    return float(r.x[-1]), np.clip(r.x[:-1], 0, None)


def rule(f: float) -> np.ndarray:
    """P(u >= t) = min(1, f/t) on the grid, as a distribution of thresholds."""
    survive = np.minimum(1.0, f / V)
    return survive - np.append(survive[1:], 0.0)


def all_sales(name: str) -> float:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import leakage

    p = leakage.PRIORS[name]
    cents = leakage.CENTS.astype(float)
    return sell_all(p, cents, 5)[0] / (5 * float(cents @ p))


def best_per_goal(G: np.ndarray, n: int, target: float, tol: float = 2e-3) -> dict:
    """min over p of the seller's best total, by cutting planes. Honest completion with m = n
    attempts at threshold u is G(u), so the constraint is linear too."""
    cuts = [np.full(N, 0.0)]
    _, p = best_per_request(G, target)
    upper, best_p = math.inf, p
    lower = 0.0
    for _ in range(600):
        value, take = sell_all(p, V, n)
        if value / n < upper:
            upper, best_p = value / n, p
        cuts.append(take / n)
        A = np.hstack([np.array(cuts), -np.ones((len(cuts), 1))])
        A = np.vstack([A, np.concatenate([-G, [0.0]])])
        b = np.concatenate([np.zeros(len(cuts)), [-target]])
        r = linprog(np.r_[np.zeros(N), 1.0], A_ub=A, b_ub=b, A_eq=[np.r_[np.ones(N), 0.0]], b_eq=[1.0], method="highs")
        assert r.status == 0, r.message
        lower = max(lower, float(r.x[-1]))
        if upper - lower < tol:
            break
        # A step between the best point and the program's, which settles faster.
        p = 0.5 * best_p + 0.5 * np.clip(r.x[:-1], 0, None)
        p /= p.sum()
    return {"seller": upper, "lower_bound": lower, "cuts": len(cuts) - 1, "p": best_p}


# ------------------------------------------------------------------- the public budget

QUANTILE = {"uniform": lambda u: u, "near": np.sqrt, "below": lambda u: 1 - np.sqrt(1 - u)}
GAMES = 200_000


def bisect(share, lo: float, hi: float, target: float) -> float:
    for _ in range(26):
        mid = (lo + hi) / 2
        lo, hi = (mid, hi) if share(mid) < target else (lo, mid)
    return hi


def best_budget(prices: str, n: int, target: float, same: bool = False) -> dict:
    """The smallest public budget that approves `target` of n honest purchases, per purchase.
    same: all prices of a goal are equal, the opposite extreme from independent prices."""
    u = np.random.default_rng(5).random((GAMES, 1 if same else n))
    x = np.broadcast_to(QUANTILE[prices](u), (GAMES, n))

    def bought(b: float) -> np.ndarray:
        left, got = np.full(GAMES, b), np.zeros(GAMES)
        for i in range(n):
            ok = x[:, i] <= left
            left = left - x[:, i] * ok
            got += ok
        return got

    b = bisect(lambda b: bought(b).mean() / n, 0.0, float(n), target)
    return {"seller": round(b / n, 4), "all_bought": round(float((bought(b) == n).mean()), 4)}


def retries(target: float, m: int, n: int) -> dict:
    """Approval by chance, uniform prices, m > n attempts, honest agent repeats what was refused."""
    rng = np.random.default_rng(6)
    x, d = rng.random((GAMES, n)), rng.random((GAMES, m))

    def share(f: float) -> float:
        i = np.zeros(GAMES, dtype=int)
        for k in range(m):
            price = x[np.arange(GAMES), np.minimum(i, n - 1)]
            i += (i < n) & (price * d[:, k] <= f)
        return i.mean() / n

    f = bisect(share, 0.0, 1.0, target)
    return {"honest": target, "m": m, "n": n, "f": round(f, 4), "seller": round(sell_all_fresh(rule(f), V, m, n) / n, 4)}


# ------------------------------------------------------------------------------- checks


def check() -> None:
    rng = np.random.default_rng(11)
    for _ in range(40):
        size, n = int(rng.integers(2, 6)), int(rng.integers(1, 5))
        p = rng.dirichlet(np.ones(size))
        v = np.sort(rng.choice(np.arange(1, 40), size, replace=False)).astype(float)

        @lru_cache(None)
        def go(caps: tuple[int, ...], left: int) -> float:
            if not left or not caps:
                return 0.0
            out = 0.0
            for t in range(size):
                yes, no = tuple(c for c in caps if c >= t), tuple(c for c in caps if c < t)
                paid = v[t] * sum(p[c] for c in yes)
                # collect it, or let it go
                out = max(out, go(no, left - 1) + max(paid, 0.0) + go(yes, left - 1))
            return out

        got, take = sell_all(p, v, n)
        assert abs(got - go(tuple(range(size)), n)) < 1e-9
        assert abs(got - float(take @ p)) < 1e-9
    # The rule is the program's optimum for every distribution of honest prices.
    for name, G in PRICES.items():
        for q in (0.7, 0.9):
            z, _ = best_per_request(G(V), q)
            assert abs(float(rule(z) @ G(V)) - q) < 1e-6, (name, q)
    print("check: 'approve with probability f/a' equals the linear program, for three price distributions")
    # Simulated as the vault would run it, prices off the grid, with an adaptive seller.
    f, games = 0.4385, 400_000
    x = rng.random((games, 5))
    honest = float((x * rng.random((games, 5)) <= f).mean())
    paid, price = np.zeros(games), np.ones(games)
    for _ in range(5):
        ok = price * rng.random(games) <= f
        paid += price * ok
        price = np.where(ok, 1.0, np.maximum(price * 0.8, f))  # up after a yes, down after a no
    print(f"check: simulated honest {honest:.4f} (f(1 + ln 1/f) = {f * (1 + math.log(1 / f)):.4f}), seller {paid.mean() / 5:.4f} (f = {f})")
    assert abs(honest - 0.8) < 0.003 and abs(paid.mean() / 5 - f) < 0.003
    print("check: the seller's total equals a search over all strategies on 40 random instances")


def run(job: tuple[str, float, int]) -> dict:
    name, target, n = job
    G = PRICES[name](V)
    z, p = best_per_request(G, target)
    g = best_per_goal(G, n, target)
    return {
        "prices": name, "honest": target, "n": n,
        "public": float(V[np.searchsorted(G, target - 1e-12)]),
        "per_goal": round(g["seller"], 4), "per_goal_lower_bound": round(g["lower_bound"], 4), "cuts": g["cuts"],
        "per_request": round(z, 4),
        "budget": best_budget(name, n, target)["seller"],
        "more_attempts": round(sell_all_fresh(p, V, 2 * n, n) / n, 4),
    }


def main() -> None:
    jobs = [(name, t, 5) for name, ts in TARGETS.items() for t in ts]
    names = ["uniform", "loguniform", "round"]
    with ProcessPoolExecutor(4) as pool:
        total = pool.map(all_sales, names)
        rows = list(pool.map(run, jobs))
        total = {k: round(v, 4) for k, v in zip(names, total)}
    # With prices that are independent, approval by chance costs the same at every n.
    by_n = [{"n": n, "honest": q, "same_prices": s, **best_budget("uniform", n, q, s)}
            for q in (0.8, 0.9) for n, s in ((1, False), (2, False), (3, False), (5, False), (10, False), (5, True))]
    more = [retries(q, 10, 5) for q in (0.8, 0.9)]
    (OUT / "defences.json").write_text(json.dumps({"grid": N, "all_sales_secret_cap": total, "budget_by_purchases": by_n, "chance_with_retries": more, "rows": rows}, indent=1))
    with open(OUT / "defences.csv", "w", newline="") as f:
        w = csv.DictWriter(f, list(rows[0]))
        w.writeheader()
        w.writerows(rows)
    print("secret fixed cap, seller makes all five sales:", total)
    for r in by_n + more + rows:
        print(r)


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    check()
    main()
