/**
 * Reads the dev server port from a webpack config for `usabl init`, the same way vite-server.ts
 * reads a Vite config: the file is parsed, never run, and only a literal number written as
 * `devServer.port` in the exported config counts. The exported config is `module.exports = ...` or
 * `export default ...`: an object, a const that holds one, a function that returns one, or a
 * webpack-merge `merge(...)` call whose last part is an object. Anything else, such as a list of
 * configs or a port set by code, is reported as unread.
 */
import { child, children, parseSource, syntaxForFile, type AstNode } from '../primitives/source-ast.js';
import { propertyValue, returnedObject, topLevelConst, unwrap, type ViteSetting } from './vite-server.js';

// The config object the file exports, and whether it is the last part of a merge, where a setting
// it leaves out may come from a part usabl does not read.
function exportedConfig(program: AstNode): { object: AstNode; merged: boolean } | null {
  let exported: AstNode | null = null;
  for (const statement of children(program, 'body')) {
    if (statement.type === 'ExportDefaultDeclaration') exported = child(statement, 'declaration');
    const assigned = statement.type === 'ExpressionStatement' ? unwrap(child(statement, 'expression')) : null;
    const left = assigned?.type === 'AssignmentExpression' ? child(assigned, 'left') : null;
    if (left?.type === 'MemberExpression' && left['computed'] !== true && child(left, 'object')?.['name'] === 'module' && child(left, 'property')?.['name'] === 'exports') {
      exported = child(assigned!, 'right');
    }
  }
  let node = unwrap(exported);
  let merged = false;
  for (let depth = 0; depth < 4 && node !== null; depth += 1) {
    if (node.type === 'ObjectExpression') return { object: node, merged };
    if (node.type === 'Identifier' && typeof node['name'] === 'string') node = unwrap(topLevelConst(program, node['name']));
    else if (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') node = returnedObject(node);
    else if (node.type === 'CallExpression' && unwrap(child(node, 'callee'))?.['name'] === 'merge') {
      const parts = children(node, 'arguments');
      node = unwrap(parts[parts.length - 1] ?? null);
      merged = merged || parts.length > 1;
      if (node?.type !== 'ObjectExpression') return null;
    } else return null;
  }
  return null;
}

/**
 * The dev server port a webpack config sets, and whether usabl could find the config the file
 * exports. When it could not, the port is unread and a message must say the config could not be
 * read, not that it sets the port with code.
 */
export function readWebpackPort(raw: string, file: string): { port: ViteSetting<number>; readable: boolean } {
  const parsed = parseSource(raw, syntaxForFile(file));
  const config = parsed.ok ? exportedConfig(parsed.program) : null;
  if (config === null) return { port: { unread: true }, readable: false };
  const devServer = propertyValue(config.object, 'devServer');
  const server = devServer === null || devServer === 'unread' ? null : unwrap(devServer);
  if (devServer === 'unread' || (server !== null && server.type !== 'ObjectExpression')) return { port: { unread: true }, readable: true };
  const value = server === null ? null : propertyValue(server, 'port');
  if (value === null) return { port: config.merged ? { unread: true } : { absent: true }, readable: true };
  const literal = value === 'unread' ? null : unwrap(value);
  const port = literal?.type === 'NumericLiteral' ? literal['value'] : null;
  const valid = typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536;
  return { port: valid ? { value: port } : { unread: true }, readable: true };
}
