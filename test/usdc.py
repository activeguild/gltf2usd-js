"""Compare a .usdc with the .usda of the same layer, spec by spec and field by field, in
OpenUSD.  pip install usd-core
usage: python3 test/usdc.py out.usda out.usdc [more.usda more.usdc ...]

USDA text has 7 significant digits and USDC full precision, so numbers may differ by that much.
"""
import math
import sys
from pxr import Sdf


def close(a, b):
    if a == b:
        return True
    return math.isclose(a, b, rel_tol=2e-6, abs_tol=1e-9)


def same(a, b):
    if type(a) is not type(b):
        return False
    if isinstance(a, float):
        return close(a, b)
    if isinstance(a, dict):  # also variant selections
        return sorted(a) == sorted(b) and all(same(a[k], b[k]) for k in a)
    if a == b:
        return True
    if hasattr(a, "GetReal"):  # quaternions
        return close(a.GetReal(), b.GetReal()) and same(a.GetImaginary(), b.GetImaginary())
    if isinstance(a, (str, bytes)) or not hasattr(a, "__len__"):
        return False
    return len(a) == len(b) and all(same(x, y) for x, y in zip(a, b))


def specs(layer):
    paths = []
    layer.Traverse(Sdf.Path.absoluteRootPath, paths.append)
    # Traverse also visits target paths, which carry no fields of their own.
    return {p for p in paths if not p.IsTargetPath()}


def fields(layer, path):
    spec = layer.GetObjectAtPath(path)
    out = {k: spec.GetInfo(k) for k in spec.ListInfoKeys() if k != "timeSamples"}
    if path.IsPropertyPath():
        times = layer.ListTimeSamplesForPath(path)
        out["timeSamples"] = {t: layer.QueryTimeSample(path, t) for t in times}
    if isinstance(spec, Sdf.PrimSpec):
        out["primChildren"] = [c.name for c in spec.nameChildren]
        out["properties"] = [p.name for p in spec.properties]
    return out


def main(usda, usdc):
    a, b = Sdf.Layer.FindOrOpen(usda), Sdf.Layer.FindOrOpen(usdc)
    errors = []
    pa, pb = specs(a), specs(b)
    for p in sorted(pa ^ pb):
        errors.append(f"{p}: only in {'usda' if p in pa else 'usdc'}")
    count = 0
    for p in sorted(pa & pb):
        if type(a.GetObjectAtPath(p)) is not type(b.GetObjectAtPath(p)):
            errors.append(f"{p}: spec types differ")
            continue
        fa, fb = fields(a, p), fields(b, p)
        for k in sorted(set(fa) | set(fb)):
            count += 1
            if k not in fa or k not in fb:
                errors.append(f"{p} {k}: only in {'usda' if k in fa else 'usdc'}")
            elif not same(fa[k], fb[k]):
                errors.append(f"{p} {k}: {str(fa[k])[:200]} != {str(fb[k])[:200]}")
    for e in errors[:50]:
        print(e)
    print(f"{usdc}: {len(errors)} difference(s) in {len(pa)} specs, {count} fields")
    return 1 if errors else 0


if __name__ == "__main__":
    args = sys.argv[1:]
    sys.exit(max(main(a, c) for a, c in zip(args[::2], args[1::2])))
