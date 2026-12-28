#!/usr/bin/env python3
"""Cross-check OMPP's schemas against a standard JSON Schema validator.

The reference node validates with its own small validator (src/core/schema.js).
This script runs the same schema corpus through the third-party Python package
`jsonschema` (Draft 2020-12) and compares every verdict with the expected one.
It proves two things: the schema files are valid standard JSON Schema, and the
built-in validator's subset gives the same answers on the corpus. It proves
nothing beyond the corpus.

One step comes first. A `pattern` is an ECMA-262 regular expression, in which
`$` matches only at the very end of the string (spec §12). `jsonschema` hands
patterns to Python's `re`, where `$` also matches before a line feed that ends
the string, so that "EUR\\n" would pass `^[A-Z]{3}$`. The specification tells
an implementation on such an engine to use its absolute end anchor, and this
script does: in the copy of the schemas it gives to the package, every `$` that
is an anchor is `\\Z`. A `\\$` and a `$` inside a character class are dollar
signs and stay. The script says how many patterns it adapted. The corpus holds
documents that end a value in a line feed; they are checked like all others.

    crosscheck.py               the check
    crosscheck.py --unadapted   the same with the patterns as published: shows
                                what an implementation that skips the step
                                accepts, and fails on exactly those documents

`jsonschema` is not a dependency of this project. If it is not installed, or
is a version this script cannot use, the script says so and exits with status 3.
Exit status otherwise: 0 agreement, 1 disagreement, 2 the script could not do
its work (a keyword it does not know how to search for patterns, or a bad
argument).
"""
import glob
import json
import os
import sys

try:
    import jsonschema
except ImportError:
    print("SKIPPED: python package 'jsonschema' is not installed")
    sys.exit(3)
try:
    from jsonschema import Draft202012Validator, RefResolver
except ImportError:
    print("SKIPPED: the installed python package 'jsonschema' has no Draft202012Validator or no RefResolver")
    sys.exit(3)

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "spec")

# The keywords of spec §12 by what their value holds. A pattern is found, and adapted, only under
# a keyword this script knows, so any other keyword stops the run instead of being passed over.
ONE_SCHEMA = ("items", "additionalProperties", "propertyNames")
SCHEMAS_BY_NAME = ("properties", "$defs")
LIST_OF_SCHEMAS = ("allOf", "anyOf", "oneOf")
NO_SCHEMA = ("$schema", "$id", "$ref", "title", "description", "type", "enum", "const", "required", "minItems", "maxItems",
             "uniqueItems", "minLength", "maxLength", "minimum", "maximum")


class CannotAdapt(Exception):
    pass


def installed_version():
    try:
        from importlib.metadata import version
        return version("jsonschema")
    except Exception:
        return getattr(jsonschema, "__version__", "of unknown version")


def absolute_end(pattern):
    """The pattern with `\\Z` in place of every `$` that is an anchor, and the number of anchors replaced.

    Without the multiline flag, which JSON Schema never sets, an unescaped `$` outside a character
    class asserts the end of the input wherever it stands in an ECMA-262 pattern. After a backslash,
    and between `[` and `]`, it is a dollar sign.
    """
    out = []
    anchors = 0
    in_class = False
    i = 0
    while i < len(pattern):
        ch = pattern[i]
        if ch == "\\":
            out.append(pattern[i:i + 2])
            i += 2
            continue
        if in_class:
            in_class = ch != "]"
        elif ch == "[":
            in_class = True
        elif ch == "$":
            ch = "\\Z"
            anchors += 1
        out.append(ch)
        i += 1
    return "".join(out), anchors


def adapt(schema, where, patterns):
    """A copy of a schema in which every pattern has an absolute end anchor.

    `patterns` collects (where, pattern as published, anchors replaced) for the report.
    """
    if isinstance(schema, bool):
        return schema
    if not isinstance(schema, dict):
        raise CannotAdapt("%s is neither an object nor a boolean" % where)
    out = {}
    for key, value in schema.items():
        at = "%s/%s" % (where, key)
        if key == "pattern":
            out[key], anchors = absolute_end(value)
            patterns.append((where, value, anchors))
        elif key in ONE_SCHEMA:
            out[key] = adapt(value, at, patterns)
        elif key in SCHEMAS_BY_NAME:
            out[key] = {name: adapt(sub, "%s/%s" % (at, name), patterns) for name, sub in value.items()}
        elif key in LIST_OF_SCHEMAS:
            out[key] = [adapt(sub, "%s/%d" % (at, i), patterns) for i, sub in enumerate(value)]
        elif key in NO_SCHEMA:
            out[key] = value
        else:
            raise CannotAdapt('%s uses the keyword "%s", which is outside the subset of spec section 12' % (where, key))
    return out


def no_fetch(uri):
    raise RuntimeError("the schemas must resolve from the local copy (spec section 12); refusing to fetch " + uri)


def main(args):
    if args not in ([], ["--unadapted"]):
        print("usage: crosscheck.py [--unadapted]")
        return 2
    as_published = args == ["--unadapted"]
    store = {}
    patterns = []
    paths = glob.glob(os.path.join(ROOT, "schemas", "*.schema.json"))
    paths += glob.glob(os.path.join(ROOT, "example-profiles", "*", "*", "schema.json"))
    for path in sorted(paths):
        with open(path, encoding="utf-8") as f:
            schema = json.load(f)
        Draft202012Validator.check_schema(schema)
        try:
            adapted = adapt(schema, schema["$id"] + "#", patterns)
        except CannotAdapt as e:
            print("CANNOT CHECK: " + str(e) + "; this script does not know where such a keyword keeps its patterns")
            return 2
        store[schema["$id"]] = schema if as_published else adapted
    with open(os.path.join(ROOT, "test-vectors", "schema-corpus.json"), encoding="utf-8") as f:
        cases = json.load(f)["cases"]
    wrong = []
    for case in cases:
        base = case["schema"].split("#")[0]
        resolver = RefResolver(base_uri=base, referrer=store[base], store=store, handlers={"http": no_fetch, "https": no_fetch})
        validator = Draft202012Validator({"$ref": case["schema"]}, resolver=resolver)
        verdict = not any(True for _ in validator.iter_errors(case["doc"]))
        if verdict != case["valid"]:
            wrong.append("%s: expected %s, standard validator says %s" % (case["name"], case["valid"], verdict))
    print("jsonschema %s, Draft 2020-12: %d schema files are valid; %d corpus cases checked, %d disagreements" % (
        installed_version(), len(store), len(cases), len(wrong)))
    if as_published:
        print("patterns handed over as published (--unadapted): for Python, $ also matches before a line feed that ends the string")
    else:
        print("%d of %d patterns given an absolute end anchor for Python (\\Z in place of $, spec section 12)" % (
            sum(1 for _, _, anchors in patterns if anchors), len(patterns)))
        for where, pattern, anchors in patterns:
            if not anchors:
                print("  NOT ANCHORED AT THE END, left as it is: %s %s" % (where, pattern))
    for w in wrong:
        print("  DISAGREE " + w)
    return 1 if wrong else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
