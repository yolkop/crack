import fs from 'node:fs';
import path from 'node:path';

import generate from '@babel/generator';
import * as parser from '@babel/parser';
import traverse, { type Binding, type NodePath, type Scope } from '@babel/traverse';
import * as t from '@babel/types';

import mappings, { type ClassMapping, type FunctionMapping } from './mappings';

import { checkArrayOfObjects, collectBindingIdentifiers, getObjectKeys, sortClassMembers } from '../../util/ast';
import { execMany } from '../../util/fastRegex';
import nameLocals from '../../util/nameLocals';

interface Decl {
    binding: Binding;
    node: t.Node;
    start: number;
    end: number;
}

interface Exposure {
    key: string;
    id: t.Identifier;
}

interface ExposureGroup {
    node: t.ObjectExpression;
    parent: t.ObjectExpression | null;
    items: Exposure[];
}

interface Round {
    code: string;
    ast: t.File;
    top: Scope;
    idAt: Map<number, NodePath<t.Identifier>>;
    pathOf: Map<t.Identifier, NodePath<t.Identifier>>;
    uses: Map<string, Set<NodePath<t.Identifier>>>;
    functions: Decl[];
    classes: Decl[];
    objects: Decl[];
    arrays: Decl[];
    commLoops: [number, number][];
    exposureGroups: ExposureGroup[];
    windowExports: Exposure[];
}

const MAX_ROUNDS = 10;
const REGEX_TRIES = 5;
const MIN_EXPOSURES = 5;

const PNPM_PATH = /\.pnpm\/@([A-Za-z]+)\+([A-Za-z]+)@[0-9]+\.[0-9]+\.[0-9]+\/node_modules\//g;
const OBSOLETE_LINE = /^\s*(?:true|false|new Date\(\)|1|0|e);\s*$/gm;

const isNameUse = (node: t.Identifier, parent: t.Node): boolean => {
    if ((t.isMemberExpression(parent) || t.isOptionalMemberExpression(parent)) && parent.property === node) return parent.computed;
    if ('key' in parent && parent.key === node && !(parent as { computed?: boolean }).computed) return false;
    return !t.isLabeledStatement(parent) && !t.isBreakStatement(parent) && !t.isContinueStatement(parent) && !t.isMetaProperty(parent);
};

const addUse = (round: Round, name: string, use: NodePath<t.Identifier>) => {
    const set = round.uses.get(name);
    if (set) set.add(use);
    else round.uses.set(name, new Set([use]));
};

const findTopScope = (program: NodePath<t.Program>): Scope => {
    const body = program.get('body');
    if (body.length !== 1 || !body[0].isExpressionStatement()) return program.scope;

    let expr: NodePath = body[0].get('expression');
    if (expr.isUnaryExpression()) expr = expr.get('argument');
    if (!expr.isCallExpression()) return program.scope;

    const callee = expr.get('callee');
    return callee.isFunction() ? callee.scope : program.scope;
};

const exposuresOf = (node: t.ObjectExpression): Exposure[] => node.properties.flatMap(prop => {
    if (t.isSpreadElement(prop) || prop.computed || !t.isIdentifier(prop.key)) return [];
    if (t.isObjectProperty(prop) && t.isIdentifier(prop.value)) return [{ key: prop.key.name, id: prop.value }];
    if (!t.isObjectMethod(prop) || prop.kind !== 'get' || prop.body.body.length !== 1) return [];

    const [stmt] = prop.body.body;
    return t.isReturnStatement(stmt) && t.isIdentifier(stmt.argument) ? [{ key: prop.key.name, id: stmt.argument }] : [];
});

const parseRound = (code: string): Round => {
    traverse.cache.clear();

    const ast = parser.parse(code, { sourceType: 'module' });
    const round: Round = {
        code,
        ast,
        top: null!,
        idAt: new Map(),
        pathOf: new Map(),
        uses: new Map(),
        functions: [],
        classes: [],
        objects: [],
        arrays: [],
        commLoops: [],
        exposureGroups: [],
        windowExports: []
    };

    const addDecl = (binding: Binding | undefined, node: t.Node) => {
        if (!binding) return;

        const decl = { binding, node, start: node.start!, end: node.end! };

        if (t.isFunction(node)) round.functions.push(decl);
        else if (t.isClass(node)) round.classes.push(decl);
        else if (t.isObjectExpression(node)) round.objects.push(decl);
        else if (t.isArrayExpression(node)) round.arrays.push(decl);
    };

    traverse(ast, {
        Program(p) {
            round.top = findTopScope(p);
        },
        Identifier(p) {
            if (!isNameUse(p.node, p.parent)) return;

            round.idAt.set(p.node.start!, p);
            round.pathOf.set(p.node, p);
            addUse(round, p.node.name, p);
        },
        VariableDeclarator(p) {
            const { id, init } = p.node;
            if (t.isIdentifier(id) && init) addDecl(p.scope.getBinding(id.name), init);
        },
        FunctionDeclaration(p) {
            if (p.node.id) addDecl(p.parentPath.scope.getBinding(p.node.id.name), p.node);
        },
        ClassDeclaration(p) {
            if (p.node.id) addDecl(p.parentPath.scope.getBinding(p.node.id.name), p.node);
        },
        ForStatement(p) {
            const { test, start, end } = p.node;
            if (test && code.slice(test.start!, test.end!).includes('isMoreDataAvailable')) round.commLoops.push([start!, end!]);
        },
        ObjectExpression(p) {
            const items = exposuresOf(p.node);
            const parent = p.parentPath.isObjectProperty() && t.isObjectExpression(p.parentPath.parent) ? p.parentPath.parent : null;
            if (items.length || parent) round.exposureGroups.push({ node: p.node, parent, items });
        },
        AssignmentExpression(p) {
            const { left, right } = p.node;
            if (!t.isMemberExpression(left) || left.computed || !t.isIdentifier(right)) return;
            if (!t.isIdentifier(left.object, { name: 'window' }) || !t.isIdentifier(left.property)) return;
            if (p.scope.getBinding('window')) return;

            round.windowExports.push({ key: left.property.name, id: right });
        }
    });

    round.functions.sort((a, b) => (a.end - a.start) - (b.end - b.start));

    return round;
};

const bindingOf = (round: Round, id: t.Identifier): Binding | undefined => {
    const use = round.pathOf.get(id);
    return use?.scope.getBinding(use.node.name);
};

const isWithin = (scope: Scope | undefined, outer: Scope): boolean => {
    for (let s = scope; s; s = s.parent) if (s === outer) return true;
    return false;
};

const conflicts = (round: Round, binding: Binding, name: string): boolean => {
    const { scope } = binding;

    const own = scope.getOwnBinding(name);
    if (own && own !== binding) return true;

    for (const usage of [...binding.referencePaths, ...binding.constantViolations]) {
        const other = usage.scope.getBinding(name);
        if (other && other !== binding && isWithin(other.scope, scope)) return true;
    }

    const { start, end } = scope.block;

    for (const use of round.uses.get(name) ?? []) {
        if (use.node.start! < start! || use.node.end! > end!) continue;

        const other = use.scope.getBinding(name);
        if (other !== binding && !(other && isWithin(other.scope, scope))) return true;
    }

    return false;
};

const renameBinding = (round: Round, binding: Binding, wanted: string, allowSuffix: boolean): string | null => {
    const old = binding.identifier.name;
    if (old === wanted) return old;

    let name = wanted;
    for (let n = 2; conflicts(round, binding, name); n++) {
        if (!allowSuffix) return null;
        name = `${wanted}_${n}`;
    }

    for (const id of collectBindingIdentifiers(binding)) {
        const use = round.pathOf.get(id);
        if (use) {
            round.uses.get(old)?.delete(use);
            addUse(round, name, use);
        }

        id.name = name;
    }

    if (binding.scope.bindings[old] === binding) binding.scope.removeOwnBinding(old);
    binding.scope.bindings[name] = binding;

    return name;
};

const resolveCapture = (round: Round, source: string, accept: (binding: Binding) => boolean = () => true, from = 0, to = round.code.length): Binding | undefined => {
    const text = from === 0 && to === round.code.length ? round.code : round.code.slice(from, to);

    for (const match of execMany(text, source, REGEX_TRIES)) {
        const span = match.indices?.[1];
        if (!span) continue;

        const use = round.idAt.get(from + span[0]);
        if (!use || use.node.end !== from + span[1]) continue;

        const binding = use.scope.getBinding(use.node.name);
        if (binding && accept(binding)) return binding;
    }
};

const findCodeOwner = (round: Round, needle: string, isFree: (binding: Binding) => boolean): Decl | undefined => {
    for (let at = round.code.indexOf(needle), tries = 0; at !== -1 && tries < 50; at = round.code.indexOf(needle, at + 1), tries++) {
        const owner = round.functions.find(d => d.start <= at && d.end >= at + needle.length);
        if (owner && isFree(owner.binding)) return owner;
    }
};

const memberNames = (node: t.Class): string[] => node.body.body.flatMap(item =>
    'computed' in item && !item.computed && t.isIdentifier(item.key) ? [item.key.name] : []);

const classMatches = (round: Round, node: t.Class, mapping: ClassMapping): boolean => {
    if ('hasProps' in mapping) {
        const names = memberNames(node);
        return mapping.hasProps.every(prop => names.includes(prop));
    }

    const ctor = node.body.body.find(item => t.isClassMethod(item) && item.kind === 'constructor');
    return !!ctor && round.code.slice(ctor.start!, ctor.end!).includes(mapping.constructorHasCode);
};

const inlineObject = (decl: Decl): boolean => {
    const { binding } = decl;
    if (!binding.constant) return false;

    const values = new Map<string, t.StringLiteral | t.NumericLiteral>();
    for (const prop of (decl.node as t.ObjectExpression).properties)
        if (t.isObjectProperty(prop) && !prop.computed && t.isIdentifier(prop.key) && (t.isStringLiteral(prop.value) || t.isNumericLiteral(prop.value)))
            values.set(prop.key.name, prop.value);

    let replaced = 0;

    for (const ref of binding.referencePaths) {
        const member = ref.parentPath;
        if (!member?.isMemberExpression() || member.node.object !== ref.node) continue;

        const { property, computed } = member.node;
        const key = !computed && t.isIdentifier(property) ? property.name : computed && t.isStringLiteral(property) ? property.value : null;
        if (key === null || !values.has(key)) continue;

        const outer = member.parentPath;
        if (outer.isAssignmentExpression({ left: member.node }) || outer.isUpdateExpression() || outer.isUnaryExpression({ operator: 'delete' })) continue;

        member.replaceWith(t.cloneNode(values.get(key)!));
        replaced++;
    }

    if (replaced !== binding.referencePaths.length) return false;

    binding.path.remove();
    return true;
};

const describeParams = (params: t.Node[]): string => params.map(p => {
    if (t.isIdentifier(p)) return p.name;
    if (t.isAssignmentPattern(p) && t.isIdentifier(p.left)) return p.left.name;
    if (t.isRestElement(p) && t.isIdentifier(p.argument)) return `...${p.argument.name}`;
    return '?';
}).join(', ');

const declaredName = (p: NodePath): string | null => {
    if ((p.isFunctionDeclaration() || p.isClassDeclaration()) && p.node.id) return p.node.id.name;
    if (p.parentPath?.isVariableDeclarator({ init: p.node }) && t.isIdentifier(p.parentPath.node.id)) return p.parentPath.node.id.name;
    return null;
};

const getNumber = (node: t.Node): number | null => {
    if (t.isNumericLiteral(node)) return node.value;
    if (t.isUnaryExpression(node) && node.operator === '-' && t.isNumericLiteral(node.argument)) return -node.argument.value;
    return null;
};

const BINARY_OPS: Record<string, (a: number, b: number) => number | boolean> = {
    '+': (a, b) => a + b,
    '-': (a, b) => a - b,
    '*': (a, b) => a * b,
    '/': (a, b) => a / b,
    '%': (a, b) => a % b,
    '**': (a, b) => a ** b,
    '<': (a, b) => a < b,
    '<=': (a, b) => a <= b,
    '>': (a, b) => a > b,
    '>=': (a, b) => a >= b,
    '==': (a, b) => a === b,
    '!=': (a, b) => a !== b,
    '===': (a, b) => a === b,
    '!==': (a, b) => a !== b
};

const foldBinary = (p: NodePath<t.BinaryExpression>) => {
    const { node } = p;

    if (node.operator === '|' && t.isNumericLiteral(node.right, { value: 0 }) && t.isExpression(node.left)) {
        p.replaceWith(node.left);
        return;
    }

    if (t.isPrivateName(node.left)) return;

    const op = BINARY_OPS[node.operator];
    const left = getNumber(node.left);
    const right = getNumber(node.right);
    if (!op || left === null || right === null) return;

    const result = op(left, right);
    if (typeof result === 'boolean') p.replaceWith(t.booleanLiteral(result));
    else if (Number.isFinite(result) && result >= 0) p.replaceWith(t.numericLiteral(result));
    else if (Number.isFinite(result)) p.replaceWith(t.unaryExpression('-', t.numericLiteral(-result)));
};

const truth = (p: NodePath): boolean | undefined => {
    if (p.isBooleanLiteral()) return p.node.value;
    if (p.isUnaryExpression({ operator: '!' })) {
        const value = truth(p.get('argument'));
        return value === undefined ? undefined : !value;
    }

    if (p.isIdentifier()) {
        const binding = p.scope.getBinding(p.node.name);
        const decl = binding?.constant ? binding.path.node : null;
        return decl && t.isVariableDeclarator(decl) && t.isBooleanLiteral(decl.init) ? decl.init.value : undefined;
    }

    if (!p.isLogicalExpression() || p.node.operator === '??') return;

    const isAnd = p.node.operator === '&&';
    const left = truth(p.get('left'));
    const right = truth(p.get('right'));

    if (left === !isAnd) return !isAnd;
    if (left === isAnd) return right;
    if (right === !isAnd && p.get('left').isPure()) return !isAnd;
};

const trimTest = (test: NodePath<t.Expression>) => {
    if (!test.isLogicalExpression() || test.node.operator === '??') return;
    if (truth(test.get('right')) === (test.node.operator === '&&')) test.replaceWith(test.node.left);
};

const isLexical = (stmt: t.Statement) =>
    (t.isVariableDeclaration(stmt) && stmt.kind !== 'var') || t.isClassDeclaration(stmt) || t.isFunctionDeclaration(stmt);

const foldIf = (p: NodePath<t.IfStatement>) => {
    trimTest(p.get('test'));

    const value = truth(p.get('test'));
    if (value === undefined) return;

    const branch = value ? p.node.consequent : p.node.alternate;

    if (!branch || (t.isBlockStatement(branch) && !branch.body.length && Array.isArray(p.container))) p.remove();
    else if (!t.isBlockStatement(branch) || !Array.isArray(p.container) || branch.body.some(isLexical)) p.replaceWith(branch);
    else p.replaceWithMultiple(branch.body);
};

const foldConditional = (p: NodePath<t.ConditionalExpression>) => {
    trimTest(p.get('test'));

    const value = truth(p.get('test'));
    if (value !== undefined) p.replaceWith(value ? p.node.consequent : p.node.alternate);
};

const isLiteral = (node: t.Node | null | undefined): node is t.BooleanLiteral | t.NullLiteral | t.NumericLiteral | t.StringLiteral =>
    t.isBooleanLiteral(node) || t.isNullLiteral(node) || t.isNumericLiteral(node) || t.isStringLiteral(node);

const inlineConstants = (ast: t.File, protectedNames: Set<string>) => {
    const scopes = new Set<Scope>();
    traverse(ast, { Scopable(p) { scopes.add(p.scope); } });

    for (const scope of scopes) for (const [name, binding] of Object.entries(scope.bindings)) {
        if (!binding.constant || protectedNames.has(name) || !binding.path.isVariableDeclarator()) continue;

        const { init } = binding.path.node;
        if (!isLiteral(init) || binding.path.parentPath?.parentPath?.isFor()) continue;

        const refs = binding.referencePaths;
        if (!refs.length) continue;

        const misused = refs.some(ref =>
            ref.parentPath?.isCallExpression({ callee: ref.node }) ||
            ref.parentPath?.isOptionalCallExpression({ callee: ref.node }) ||
            ref.parentPath?.isMemberExpression({ object: ref.node }) ||
            ref.parentPath?.isOptionalMemberExpression({ object: ref.node }));
        if (misused) continue;

        for (const ref of refs) {
            if (ref.parentPath?.isObjectProperty({ value: ref.node })) ref.parentPath.node.shorthand = false;
            ref.replaceWith(t.cloneNode(init));
        }

        binding.path.remove();
    }
};

const cleanup = (ast: t.File, protectedNames: Set<string>) => {
    traverse.cache.clear();

    traverse(ast, {
        ExpressionStatement(p) {
            if (t.isStringLiteral(p.node.expression) || t.isIdentifier(p.node.expression)) p.remove();
        },
        BinaryExpression: { exit: foldBinary }
    });

    inlineConstants(ast, protectedNames);

    traverse(ast, {
        BinaryExpression: { exit: foldBinary },
        IfStatement: { exit: foldIf },
        ConditionalExpression: { exit: foldConditional },
        ClassBody(p) {
            sortClassMembers(p.node);
        }
    });
};

const buildMappedFile = async (inputJS: string): Promise<string> => {
    const start = Date.now();
    let lastBench = start;

    const benchmark = () => {
        const bench = ((Date.now() - lastBench) / 1000).toFixed(3) + 's';
        lastBench = Date.now();
        return bench;
    };

    let code = inputJS.replace(PNPM_PATH, '').replace(OBSOLETE_LINE, '');
    console.log('[pre] inputJS size:', code.length);

    const assigned = new Set<string>();
    const renamedFrom = new Map<string, string>();
    const suffixed: string[] = [];
    const paramIssues: string[] = [];

    const isNamed = (binding: Binding) => assigned.has(binding.identifier.name);
    const isFree = (binding: Binding) => !isNamed(binding);
    const isMinified = (binding: Binding) => binding.identifier.name.length <= 2 && isFree(binding);

    const claim = (round: Round, binding: Binding, name: string): boolean => {
        if (assigned.has(name) || isNamed(binding)) return false;

        const old = binding.identifier.name;
        const final = renameBinding(round, binding, name, true)!;

        assigned.add(name);
        assigned.add(final);
        renamedFrom.set(final, old);
        if (final !== name) suffixed.push(`${name} -> ${final} (was ${old})`);

        return final !== old;
    };

    const resolveMappings = (round: Round, roundNumber: number): number => {
        let changes = 0;

        const eligible = (mapping: { name: string; after?: boolean }) => !assigned.has(mapping.name) && !(mapping.after && roundNumber === 1);
        const take = (binding: Binding | undefined, name: string) => {
            if (binding && claim(round, binding, name)) changes++;
        };

        for (const mapping of mappings.classes) {
            if (!eligible(mapping)) continue;
            take(round.classes.find(d => isFree(d.binding) && classMatches(round, d.node as t.Class, mapping))?.binding, mapping.name);
        }

        for (const mapping of mappings.objects) {
            if (!eligible(mapping)) continue;

            const hit = round.objects.find(d => {
                if (!isFree(d.binding)) return false;
                const keys = getObjectKeys(d.node as t.ObjectExpression);
                return mapping.hasKeys.every(key => keys.includes(key)) && (!mapping.keyCount || keys.length === mapping.keyCount);
            });

            if (!hit) continue;

            if (mapping.inline && inlineObject(hit)) {
                assigned.add(mapping.name);
                changes++;
            } else take(hit.binding, mapping.name);
        }

        for (const mapping of mappings.constants) {
            if (!eligible(mapping)) continue;
            take(round.arrays.find(d => isFree(d.binding) && checkArrayOfObjects(d.node as t.ArrayExpression, mapping.objectHasProps))?.binding, mapping.name);
        }

        for (const mapping of mappings.functions) {
            if (!eligible(mapping) || !('hasCode' in mapping) || !mapping.hasCode) continue;
            take(findCodeOwner(round, mapping.hasCode, isFree)?.binding, mapping.name);
        }

        const isTop = (binding: Binding) => binding.scope === round.top;

        for (const mapping of mappings.variables) {
            if (eligible(mapping)) take(resolveCapture(round, mapping.regex.source, isTop), mapping.name);
        }

        for (const mapping of mappings.functions) {
            if (eligible(mapping) && 'regex' in mapping) take(resolveCapture(round, mapping.regex.source), mapping.name);
        }

        for (const mapping of mappings.commSwitch) {
            if (!eligible(mapping)) continue;

            for (const [from, to] of round.commLoops) {
                const binding = resolveCapture(round, mapping.regex.source, undefined, from, to);
                if (binding) {
                    take(binding, mapping.name);
                    break;
                }
            }
        }

        return changes;
    };

    const applyHeuristics = (round: Round): number => {
        let changes = 0;

        const consider = ({ key, id }: Exposure) => {
            const binding = bindingOf(round, id);
            if (!binding || binding.scope !== round.top || !isMinified(binding)) return;
            if (!t.isValidIdentifier(key) || assigned.has(key)) return;
            if (claim(round, binding, key)) changes++;
        };

        round.windowExports.forEach(consider);

        const qualified = new Set<t.ObjectExpression>();

        for (const group of round.exposureGroups) {
            const own = group.items.filter(item => bindingOf(round, item.id)?.scope === round.top).length;
            if (own >= MIN_EXPOSURES || (group.parent && qualified.has(group.parent))) qualified.add(group.node);
            if (qualified.has(group.node)) group.items.forEach(consider);
        }

        return changes;
    };

    const applyParams = (round: Round) => {
        const classMappings = new Map<string, ClassMapping>(mappings.classes.map(m => [m.name, m]));
        const functionMappings = new Map<string, FunctionMapping>(mappings.functions.map(m => [m.name, m]));

        const renameParams = (fn: NodePath<t.Function>, names: string[] | undefined, label: string) => {
            const paramId = (param: t.Node) => t.isAssignmentPattern(param) ? param.left : t.isRestElement(param) ? param.argument : param;

            if (!names) {
                if (fn.node.params.some(param => t.isIdentifier(paramId(param)))) paramIssues.push(`${label}(${describeParams(fn.node.params)}): not mapped`);
                return;
            }

            const missing = fn.node.params.filter((param, i) => !names[i] && t.isIdentifier(paramId(param)));
            if (missing.length) paramIssues.push(`${label}(${describeParams(fn.node.params)}): ${missing.length} of ${fn.node.params.length} not mapped`);

            fn.node.params.forEach((param, i) => {
                const id = t.isAssignmentPattern(param) ? param.left : t.isRestElement(param) ? param.argument : param;
                const name = names[i];
                if (!name || !t.isIdentifier(id) || id.name === name) return;

                const binding = fn.scope.getOwnBinding(id.name);
                if (binding && renameBinding(round, binding, name, false) === null)
                    paramIssues.push(`${label}: param ${id.name} -> ${name} conflicts with an existing name`);
            });
        };

        traverse(round.ast, {
            Class(p) {
                const name = declaredName(p);
                const mapping = name ? classMappings.get(name) : undefined;
                if (!name || !mapping) return;

                for (const member of p.get('body').get('body')) {
                    if (!member.isClassMethod() || member.node.computed || !t.isIdentifier(member.node.key)) continue;

                    if (member.node.kind === 'constructor') renameParams(member, mapping.constructorParams, `[class] ${name}.constructor`);
                    else if (member.node.kind !== 'get' && member.node.params.length)
                        renameParams(member, mapping.methodParams?.[member.node.key.name], `[class] ${name}.${member.node.key.name}`);
                }
            },
            Function(p) {
                if (p.isClassMethod() || p.isObjectMethod()) return;

                const name = declaredName(p);
                const mapping = name ? functionMappings.get(name) : undefined;
                if (name && mapping) return renameParams(p, mapping.params, `[function] ${name}`);

                const assignment = p.parentPath;
                if (!assignment.isAssignmentExpression({ right: p.node })) return;

                const { left } = assignment.node;
                if (!t.isMemberExpression(left) || left.computed || !t.isIdentifier(left.property)) return;
                if (!t.isMemberExpression(left.object) || !t.isIdentifier(left.object.property, { name: 'prototype' }) || !t.isIdentifier(left.object.object)) return;

                const owner = left.object.object.name;
                const ownerMapping = functionMappings.get(owner);
                if (ownerMapping) renameParams(p, ownerMapping.methodParams?.[left.property.name], `[function] ${owner}.${left.property.name}`);
            }
        });
    };

    let round = parseRound(code);
    console.log('[round 1] parsed in', benchmark());

    for (let roundNumber = 1; roundNumber <= MAX_ROUNDS; roundNumber++) {
        if (roundNumber > 1) {
            code = generate(round.ast).code;
            round = parseRound(code);
        }

        let changes = resolveMappings(round, roundNumber);
        const fromMappings = changes;
        if (!changes) changes = applyHeuristics(round);

        console.log(`[round ${roundNumber}] ${fromMappings} mapped, ${changes - fromMappings} inferred in`, benchmark());
        if (!changes) break;
    }

    applyParams(round);
    console.log('[params] renamed parameters in', benchmark());

    code = generate(round.ast).code;
    const finalAst = parser.parse(code, { sourceType: 'module' });
    cleanup(finalAst, assigned);
    console.log('[cleanup] folded & inlined constants in', benchmark());

    console.log(`[locals] named ${nameLocals(finalAst)} locals in`, benchmark());

    const allNames = [...mappings.classes, ...mappings.functions, ...mappings.objects, ...mappings.constants, ...mappings.variables, ...mappings.commSwitch].map(m => m.name);
    const unresolved = [...new Set(allNames)].filter(name => !assigned.has(name));
    const inferred = [...assigned].filter(name => !allNames.includes(name) && renamedFrom.has(name));

    const section = (title: string, lines: string[]) => [`== ${title} (${lines.length}) ==`, ...(lines.length ? lines : ['(none)']), ''];
    const reportPath = path.join(import.meta.dirname, '..', '..', '..', 'worksp', 'shellshock.report');

    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, [
        `shellshock.report - ${new Date().toLocaleString()}`,
        '',
        ...section('unresolved mappings', unresolved),
        ...section('inferred names', inferred.map(name => `${renamedFrom.get(name)} -> ${name}`)),
        ...section('suffixed names', suffixed),
        ...section('unmapped params', paramIssues)
    ].join('\n'));

    console.log(`[report] ${renamedFrom.size} named (${inferred.length} inferred), ${unresolved.length} unresolved, ${paramIssues.length} param issues ->`, reportPath);

    const finalCode = generate(finalAst).code;
    console.log('[final] generated code in', benchmark());
    console.log('AST finished in', ((Date.now() - start) / 1000).toFixed(3) + 's');

    return finalCode;
};

export default buildMappedFile;
