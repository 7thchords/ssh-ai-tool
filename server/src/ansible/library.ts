import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseAllDocuments } from 'yaml';

export interface Project {
  name: string;
  entry: string;
  files: Record<string, string>; // Base64 keeps templates and binary assets intact.
}

export interface Book {
  id: string;
  name: string;
  entry: string;
  revision: string;
  updated: string;
}

export function idOf(id: string) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) throw Error('无效的记录编号');
  return id;
}

export function validPath(name: string) {
  if (
    typeof name !== 'string' ||
    name.length > 220 ||
    name
      .split('/')
      .some(
        (part) =>
          !part ||
          /[. ]$|[<>:"\\|?*\x00-\x1f]|^(?:con|aux|prn|nul|com\d|lpt\d)(?:\.|$)/i.test(part) ||
          ['__proto__', 'prototype', 'constructor', '.git', '.ssh'].includes(part.toLowerCase()),
      )
  ) {
    throw Error('无效的项目路径：' + name);
  }
  return name;
}

export function validate(project: Project) {
  if (!project || typeof project.name !== 'string' || !project.name.trim() || project.name.length > 100)
    throw Error('请填写项目名称（最多 100 字）');
  const { files, entry } = project;
  if (!files || !Object.hasOwn(files, validPath(entry)) || !/\.ya?ml$/i.test(entry))
    throw Error('请选择 YAML 入口文件');
  const seen = new Set<string>();
  let bytes = 0;
  for (const [filename, data] of Object.entries(files)) {
    const key = validPath(filename).toLowerCase();
    if (seen.has(key) || typeof data !== 'string' || Buffer.from(data, 'base64').toString('base64') !== data)
      throw Error('文件重名或编码错误：' + filename);
    seen.add(key);
    bytes += Buffer.byteLength(data, 'base64');
    if (bytes > 32 * 1024 ** 2 || seen.size > 1000) throw Error('单个项目最多 1000 个文件、32 MiB');
  }
  const text = Buffer.from(files[entry], 'base64').toString();
  if (!text.trim() || text.length > 2_000_000) throw Error('入口文件为空或超过 200 万字符');
  for (const doc of parseAllDocuments(text)) {
    if (doc.errors.length) throw Error(entry + ' · ' + doc.errors[0].message);
  }
}

export function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function writeJson(file: string, data: unknown) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function writeProject(dir: string, project: Project) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [name, content] of Object.entries(project.files)) {
    const dest = path.join(dir, validPath(name));
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.writeFileSync(dest, Buffer.from(content, 'base64'), { flag: 'wx', mode: 0o600 });
  }
}

export function loadProject(dir: string, book: Book): Project {
  const files: Record<string, string> = {};
  let bytes = 0;
  function visit(relative: string) {
    for (const child of fs.readdirSync(path.join(dir, relative), { withFileTypes: true })) {
      const key = validPath(path.posix.join(relative, child.name));
      if (child.isDirectory()) visit(key);
      else if (child.isFile()) {
        const file = path.join(dir, key);
        bytes += fs.statSync(file).size;
        if (bytes > 32 * 1024 ** 2 || Object.keys(files).length >= 1000)
          throw Error('项目超过 32 MiB 或 1000 个文件');
        files[key] = fs.readFileSync(file).toString('base64');
      } else throw Error('不支持链接或设备文件');
    }
  }
  visit('');
  return { name: book.name, entry: book.entry, files };
}

export class Library {
  constructor(readonly root: string) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  }

  list(): Book[] {
    return fs
      .readdirSync(this.root)
      .filter((f) => f.endsWith('.json'))
      .map((f) => readJson<Book>(path.join(this.root, f)))
      .sort((a, b) => b.updated.localeCompare(a.updated));
  }

  get(id: string) {
    const book = readJson<Book>(path.join(this.root, idOf(id) + '.json'));
    return { ...book, ...loadProject(path.join(this.root, idOf(book.revision)), book) };
  }

  exists(id: string) {
    return fs.existsSync(path.join(this.root, idOf(id) + '.json'));
  }

  save(input: Project & Partial<Book> & { draftId?: string }) {
    validate(input);
    const id = input.id ? idOf(input.id) : input.draftId ? idOf(input.draftId) : randomUUID();
    if (!input.id && this.exists(id)) throw Error('此草稿已经保存，请重新打开');
    const meta = path.join(this.root, id + '.json');
    const previous = input.id ? readJson<Book>(meta) : undefined;
    if (previous && previous.revision !== input.revision) throw Error('项目已更新，请重新打开');
    const book: Book = {
      id,
      revision: randomUUID(),
      updated: new Date().toISOString(),
      name: input.name.trim(),
      entry: input.entry,
    };
    const folder = path.join(this.root, book.revision);
    try {
      writeProject(folder, input);
      writeJson(meta, book);
    } catch (error) {
      fs.rmSync(folder, { recursive: true, force: true });
      throw error;
    }
    if (previous) fs.rmSync(path.join(this.root, idOf(previous.revision)), { recursive: true, force: true });
    return book;
  }

  remove(id: string) {
    const file = path.join(this.root, idOf(id) + '.json');
    const book = readJson<Book>(file);
    fs.unlinkSync(file);
    fs.rmSync(path.join(this.root, idOf(book.revision)), { recursive: true, force: true });
  }
}
