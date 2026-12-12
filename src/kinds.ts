/**
 * The kinds of project that are a program instead of a web page. Each is a
 * language that needs nothing installed beyond itself: the program is run,
 * and its tests are run, with what the language brings. Projects that need
 * packages are a later step, because fetching and trusting other people's
 * code on a shared server is a job of its own.
 */

export type ProgramKind = "python" | "node";
export type ProjectKind = "page" | ProgramKind;

export interface Program {
  /** What a person chooses: "Python program". */
  label: string;
  /** The file a run starts from. */
  entry: string;
  /** How the program is started. Fixed here, never taken from a project's own files. */
  run: string;
  /** What must pass before a change is kept. */
  verify: string[];
  /** Told to the model with every task. */
  rules: string;
  /** Extra lines for .gitignore. */
  ignore: string;
  /** The files a new project starts with: a program that already runs, and one test that already passes. */
  files: (title: string) => Record<string, string>;
}

const COMMON = [
  "It is run with no packages installed and no network, so use only what the language itself provides.",
  "It may be given typed input all at once on standard input, or none at all: read input with a fallback, and never wait for a key press or loop for ever.",
  "Keep the part that does the work in functions that the tests can call, and add or update tests for what you build.",
].join("\n");

export const PROGRAMS: Record<ProgramKind, Program> = {
  python: {
    label: "Python program",
    entry: "main.py",
    run: "python3 main.py",
    verify: ["python3 -m unittest -q"],
    rules: `This project is a Python 3 program. It is started with \`python3 main.py\`, and its tests are files named test_*.py that use unittest.\n${COMMON}`,
    ignore: "__pycache__/\n*.pyc\n",
    files: (title) => ({
      "main.py": `"""${title.replace(/["\\]/g, "")}"""\n\n\ndef greeting(name: str) -> str:\n    """The line this program prints. Replace it with what your program should do."""\n    return f"Hello from {name}!"\n\n\ndef main() -> None:\n    print(greeting(${JSON.stringify(title)}))\n\n\nif __name__ == "__main__":\n    main()\n`,
      "test_main.py": `import unittest\n\nfrom main import greeting\n\n\nclass GreetingTest(unittest.TestCase):\n    def test_names_who_it_is_from(self):\n        self.assertEqual(greeting("Ada"), "Hello from Ada!")\n\n\nif __name__ == "__main__":\n    unittest.main()\n`,
    }),
  },
  node: {
    label: "JavaScript program",
    entry: "main.js",
    run: "node main.js",
    verify: ["node --test"],
    rules: `This project is a JavaScript program for Node.js, written as ES modules. It is started with \`node main.js\`, and its tests are files named *.test.js that use node:test and node:assert.\n${COMMON}`,
    ignore: "",
    files: (title) => ({
      "package.json": `${JSON.stringify({ name: "program", private: true, type: "module", scripts: { start: "node main.js", test: "node --test" } }, null, 2)}\n`,
      "greeting.js": `/** The line this program prints. Replace it with what your program should do. */\nexport function greeting(name) {\n  return \`Hello from \${name}!\`;\n}\n`,
      "main.js": `import { greeting } from "./greeting.js";\n\nconsole.log(greeting(${JSON.stringify(title)}));\n`,
      "greeting.test.js": `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { greeting } from "./greeting.js";\n\ntest("names who it is from", () => {\n  assert.equal(greeting("Ada"), "Hello from Ada!");\n});\n`,
    }),
  },
};

export const isProgramKind = (v: unknown): v is ProgramKind => v === "python" || v === "node";
