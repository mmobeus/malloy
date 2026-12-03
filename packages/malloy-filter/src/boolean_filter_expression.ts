/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {BooleanFilter, FilterParserResponse} from './filter_interface';
import {rustFilterCore} from './rust-core';

/**
 * The TypeScript implementation. This is what runs, always, unless the
 * experimental Rust core has been explicitly enabled — see ./rust-core.ts and
 * RUST-PORT-NOTICE.md. Upstream Malloy has only this.
 */
const typescriptImpl = {
  parse(srcText: string): FilterParserResponse<BooleanFilter> {
    if (srcText.match(/^\s*$/)) {
      return {parsed: null, log: []};
    }
    const ret: FilterParserResponse<BooleanFilter> = {parsed: null, log: []};
    let src = srcText.toLowerCase().trim().replace(/\s\s+/, ' ');
    let negate = false;
    if (src.startsWith('not ')) {
      negate = true;
      src = src.slice(4);
    }
    if (src === 'true') {
      ret.parsed = {operator: 'true'};
    } else if (src === '=true') {
      ret.parsed = {operator: '=true'};
    } else if (src === 'false') {
      ret.parsed = {operator: 'false'};
    } else if (src === '=false') {
      ret.parsed = {operator: '=false'};
    } else if (src === 'null') {
      ret.parsed = {operator: 'null'};
    } else if (src === 'none') {
      ret.parsed = {operator: 'none'};
    } else {
      const nonSpace = srcText.match(/[^\s]/);
      const startIndex = nonSpace ? (nonSpace.index ?? 0) : 0;
      ret.log = [
        {
          message: `Illegal boolean filter '${src}'. Must be one of true,=true,false,=false,null,none`,
          severity: 'error',
          startIndex,
          endIndex: startIndex + srcText.length - 1,
        },
      ];
    }
    if (negate && ret.parsed) {
      ret.parsed.not = true;
    }
    return ret;
  },
  unparse(bc: BooleanFilter | null): string {
    if (bc === null) {
      return '';
    }
    const n = bc.not ? 'not ' : '';
    return n + bc.operator;
  },
};

export const BooleanFilterExpression = {
  parse(srcText: string): FilterParserResponse<BooleanFilter> {
    const rust = rustFilterCore();
    if (rust) {
      return JSON.parse(
        rust.parseBoolean(srcText)
      ) as FilterParserResponse<BooleanFilter>;
    }
    return typescriptImpl.parse(srcText);
  },

  unparse(bc: BooleanFilter | null): string {
    const rust = rustFilterCore();
    if (rust) {
      return rust.unparseBoolean(JSON.stringify(bc ?? null));
    }
    return typescriptImpl.unparse(bc);
  },
};
