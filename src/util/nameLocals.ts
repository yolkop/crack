import traverse, { type Binding, type NodePath, type Scope } from '@babel/traverse';
import * as t from '@babel/types';

import { collectBindingIdentifiers } from './ast';

const RESERVED = new Set([
    'arguments', 'eval', 'undefined', 'NaN', 'Infinity', 'window', 'document', 'location', 'name', 'history', 'screen',
    'navigator', 'console', 'parent', 'top', 'self', 'frames', 'length', 'status', 'origin', 'closed', 'event'
]);

const nameLocals = (ast: t.File): number => {
    const scopes = new Set<Scope>();
    const globals = new Set<string>();
    const candidates = new Map<Binding, string>();

    const suggest = (binding: Binding | undefined, name: string) => {
        if (binding && binding.identifier.name.length === 1 && !candidates.has(binding)) candidates.set(binding, name);
    };

    const onCall = (p: NodePath<t.CallExpression | t.OptionalCallExpression>) => {
        const { callee } = p.node;
        const method = t.isIdentifier(callee) ? callee : (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) && !callee.computed ? callee.property : null;
        if (!t.isIdentifier(method, { name: 'addEventListener' })) return;

        const listener = p.get('arguments')[1];
        if (!listener?.isFunction()) return;

        const [param] = listener.node.params;
        if (t.isIdentifier(param)) suggest(listener.scope.getOwnBinding(param.name), 'event');
    };

    traverse.cache.clear();

    traverse(ast, {
        Scopable(p) {
            scopes.add(p.scope);
        },
        ReferencedIdentifier(p) {
            const { name } = p.node as t.Identifier;
            if (!p.scope.getBinding(name)) globals.add(name);
        },
        'AssignmentExpression|UpdateExpression|ForXStatement'(p: NodePath) {
            const target = p.isUpdateExpression() ? p.node.argument : (p.node as t.AssignmentExpression | t.ForOfStatement).left;
            if (t.isVariableDeclaration(target)) return;

            for (const name of Object.keys(t.getBindingIdentifiers(target))) if (!p.scope.getBinding(name)) globals.add(name);
        },
        ObjectPattern(p) {
            for (const prop of p.node.properties) {
                if (!t.isObjectProperty(prop) || prop.computed || !t.isIdentifier(prop.key)) continue;

                const id = t.isAssignmentPattern(prop.value) ? prop.value.left : prop.value;
                if (!t.isIdentifier(id)) continue;

                const binding = p.scope.getBinding(id.name);
                if (binding?.identifier === id) suggest(binding, prop.key.name);
            }
        },
        VariableDeclarator(p) {
            const { id, init } = p.node;
            const source = t.isAssignmentExpression(init, { operator: '=' }) ? init.left : init;
            if (!t.isIdentifier(id) || (!t.isMemberExpression(source) && !t.isOptionalMemberExpression(source))) return;
            if (source.computed || !t.isIdentifier(source.property)) return;

            const binding = p.scope.getBinding(id.name);
            if (binding?.constant) suggest(binding, source.property.name);
        },
        CatchClause(p) {
            const { param } = p.node;
            if (t.isIdentifier(param)) suggest(p.scope.getOwnBinding(param.name), 'err');
        },
        CallExpression: onCall,
        OptionalCallExpression: onCall
    });

    const declaredWithin = new Map<Scope, Set<string>>();

    const declare = (scope: Scope, name: string) => {
        for (let s: Scope | undefined = scope; s; s = s.parent) {
            const names = declaredWithin.get(s);
            if (names) names.add(name);
            else declaredWithin.set(s, new Set([name]));
        }
    };

    for (const scope of scopes) for (const name of Object.keys(scope.bindings)) declare(scope, name);

    const isSafe = (binding: Binding, name: string): boolean => {
        if (name.length < 3 ||!t.isValidIdentifier(name) || globals.has(name)) return false;
        if (name !== 'event' && (RESERVED.has(name) || name in globalThis)) return false;
        if (declaredWithin.get(binding.scope)?.has(name)) return false;

        for (let s: Scope | undefined = binding.scope; s; s = s.parent) if (s.hasOwnBinding(name)) return false;
        return true;
    };

    let renamed = 0;

    for (const [binding, name] of candidates) {
        if (!isSafe(binding, name)) continue;

        const old = binding.identifier.name;
        const ids = collectBindingIdentifiers(binding);

        for (const violation of binding.constantViolations)
            if (violation.isUpdateExpression() && t.isIdentifier(violation.node.argument, { name: old })) ids.add(violation.node.argument);

        for (const id of ids) id.name = name;

        binding.scope.removeOwnBinding(old);
        binding.scope.bindings[name] = binding;
        declare(binding.scope, name);
        renamed++;
    }

    traverse(ast, {
        ObjectProperty(p) {
            const { key, value, computed } = p.node;
            const id = t.isAssignmentPattern(value) ? value.left : value;
            if (p.parentPath.isObjectPattern() && !computed && t.isIdentifier(key) && t.isIdentifier(id, { name: key.name })) p.node.shorthand = true;
        }
    });

    return renamed;
};

export default nameLocals;
