import generate from '@babel/generator';
import * as parser from '@babel/parser';
import traverse, { type NodePath, type Scope } from '@babel/traverse';
import * as t from '@babel/types';
import fs from 'node:fs';

const input = fs.readFileSync(process.argv[2], 'utf-8');
const isHome = input.includes('createElementVNode');

const ast = parser.parse(input, { sourceType: 'module' });

type Category = 'variables' | 'functions' | 'classes' | 'parameters';

const suspicious: Record<Category, Map<string, number[]>> = {
    variables: new Map(),
    functions: new Map(),
    classes: new Map(),
    parameters: new Map()
};

const ssJS = [
    'v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7', 'v8', '_x', '_y', '_z',
    'dx', 'dy', 'dz', 'hp', 'id', 'ip', 'ok', 'on', 'rx', 'ry', 'rz',
    'ui', 'PI', 'bb', 'ga', 'up', 'ws', 'to', 'ms', 'fn'
];

const home = [
    'ad', 'cx', 'cy', 'dx', 'dy', 'ga', 'id', 'ok', 'on',
    'no', 'ps', 'rx', 'ry', 'ui', 'up'
];

const known = new Set(isHome ? home : ssJS);

let topScope: Scope | null = null;

const findTopScope = (program: NodePath<t.Program>): Scope => {
    const body = program.get('body');
    if (body.length !== 1 || !body[0].isExpressionStatement()) return program.scope;

    let expr: NodePath = body[0].get('expression');
    if (expr.isUnaryExpression()) expr = expr.get('argument');
    if (!expr.isCallExpression()) return program.scope;

    const callee = expr.get('callee');
    return callee.isFunction() ? callee.scope : program.scope;
};

const isObfuscated = (path: NodePath<t.Identifier>): boolean => {
    const { name } = path.node;
    if (known.has(name)) return false;
    if (/^[a-zA-Z$_][a-zA-Z0-9$_]$/.test(name)) return true;
    return name.length === 1 && path.scope.getBinding(name)?.scope === topScope;
};

const flag = (category: Category, path: NodePath<t.Identifier>) => {
    const line = path.node.loc?.start.line ?? 0;
    const lines = suspicious[category].get(path.node.name);
    if (lines) lines.push(line);
    else suspicious[category].set(path.node.name, [line]);
};

const inCommSwitch = (path: NodePath) => !!path.findParent(p =>
    t.isSwitchStatement(p.node) &&
    t.isIdentifier(p.node.discriminant) &&
    p.node.cases.some(c => c.consequent.some(s => generate(s).code.includes('isMoreDataAvailable'))));

traverse(ast, {
    Program(path) {
        topScope = findTopScope(path);
    },
    Identifier(path) {
        if (!isObfuscated(path)) return;

        const parent = path.parent;

        if (t.isVariableDeclarator(parent) && parent.id === path.node) {
            if (!inCommSwitch(path)) flag('variables', path);
        } else if ((t.isFunctionDeclaration(parent) || t.isFunctionExpression(parent)) && parent.id === path.node) {
            flag('functions', path);
        } else if ((t.isClassDeclaration(parent) || t.isClassExpression(parent)) && parent.id === path.node) {
            flag('classes', path);
        } else if (t.isFunction(parent) && path.listKey === 'params') {
            flag('parameters', path);
        }
    }
});

let total = 0;

for (const [category, names] of Object.entries(suspicious)) {
    if (names.size === 0) continue;

    total += names.size;
    console.log(`\n[${category}] ${names.size} suspicious names:`);

    for (const [name, lines] of [...names].sort(([a], [b]) => a.localeCompare(b))) {
        const shown = lines.slice(0, 5).join(', ') + (lines.length > 5 ? `, +${lines.length - 5}` : '');
        console.log(`  ${name.padEnd(4)} line ${shown}`);
    }
}

if (total === 0) console.log('nothing suspicious found');
