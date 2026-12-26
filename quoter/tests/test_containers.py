"""Each maker's image must hold the files its models read: a missing one doesn't stop the maker, it silently stops its bids."""
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.parametrize("maker", ["reference", "mistral", "sirocco", "hosted"])
def test_every_maker_ships_the_data_files_its_models_read(maker):
    # each of our makers loads both XLM models: its own, and the other one, which caps its bids (DECISIONS E29)
    read = set(re.findall(r'chain\.ROOT / "(docs/[^"]+)"', (ROOT / "quoter/src/ombrelle_quoter/marketdata.py").read_text()))
    assert read, "the models read no file from docs/ any more: this test has nothing to check"
    lines = (ROOT / "containers" / f"maker-{maker}.Containerfile").read_text().splitlines()
    for path in read:
        assert (ROOT / path).exists()
        assert f"COPY {path} /app/{path}" in lines
