// CPF/CNPJ FALSOS mas com dígito verificador certo, para seed, simulação e teste.
// Desde a 0081 o banco recusa documento inválido no insert/mudança (cpf_valido / cnpj_valido),
// então todo script que cadastra entregador ou loja usa este gerador. Mesmo algoritmo da 0081
// e do lib/validacao.ts. Nunca usar para dado de gente real.
//   cpfDe(n) / cnpjDe(n)      → determinístico pelo número (seed estável e sem colisão por índice)
//   cpfFalso() / cnpjFalso()  → aleatório
//   cpfValido(s) / cnpjValido(s) → confere (usado no autoteste: node scripts/doc-falso.mjs)

import { pathToFileURL } from "node:url";

const dvCpf = (d) => {
  const calc = (len) => {
    let s = 0;
    for (let i = 0; i < len; i++) s += d[i] * (len + 1 - i);
    const r = (s * 10) % 11;
    return r === 10 ? 0 : r;
  };
  d.push(calc(9));
  d.push(calc(10));
  return d;
};
const dvCnpj = (d) => {
  const calc = (pesos) => {
    const s = pesos.reduce((a, p, i) => a + d[i] * p, 0) % 11;
    return s < 2 ? 0 : 11 - s;
  };
  d.push(calc([5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]));
  d.push(calc([6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]));
  return d;
};
const fmtCpf = (d) => { const s = d.join(""); return `${s.slice(0, 3)}.${s.slice(3, 6)}.${s.slice(6, 9)}-${s.slice(9)}`; };
const fmtCnpj = (d) => { const s = d.join(""); return `${s.slice(0, 2)}.${s.slice(2, 5)}.${s.slice(5, 8)}/${s.slice(8, 12)}-${s.slice(12)}`; };
const repetido = (d) => d.every((x) => x === d[0]);

// n → 9 dígitos base (o "100000000 +" evita base toda zerada/repetida)
export function cpfDe(n) {
  let base = String(100000000 + (Math.abs(Math.trunc(n)) % 800000000)).split("").map(Number);
  if (repetido(base)) base[8] = (base[8] + 1) % 10;
  return fmtCpf(dvCpf(base));
}
// n → 8 dígitos raiz + filial 0001
export function cnpjDe(n) {
  let raiz = String(10000000 + (Math.abs(Math.trunc(n)) % 80000000)).split("").map(Number);
  if (repetido(raiz)) raiz[7] = (raiz[7] + 1) % 10;
  return fmtCnpj(dvCnpj([...raiz, 0, 0, 0, 1]));
}
const aleatorio = (max) => Math.floor(Math.random() * max);
export const cpfFalso = () => cpfDe(aleatorio(800000000));
export const cnpjFalso = () => cnpjDe(aleatorio(80000000));

export function cpfValido(s) {
  const d = String(s ?? "").replace(/\D/g, "").split("").map(Number);
  if (d.length !== 11 || repetido(d)) return false;
  return dvCpf(d.slice(0, 9)).join("") === d.join("");
}
export function cnpjValido(s) {
  const d = String(s ?? "").replace(/\D/g, "").split("").map(Number);
  if (d.length !== 14 || repetido(d)) return false;
  return dvCnpj(d.slice(0, 12)).join("") === d.join("");
}

// autoteste: node scripts/doc-falso.mjs
if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/").replace(/^\//, "")}`) {
  const conhecidos = [["529.982.247-25", true], ["123.456.789-00", false], ["000.000.001-91", true], ["111.111.111-11", false]];
  const cnpjs = [["11.222.333/0001-81", true], ["11.222.333/0001-00", false]];
  let f = 0;
  for (const [v, e] of conhecidos) if (cpfValido(v) !== e) { f++; console.log("FALHA cpf", v); }
  for (const [v, e] of cnpjs) if (cnpjValido(v) !== e) { f++; console.log("FALHA cnpj", v); }
  for (let i = 0; i < 2000; i++) {
    if (!cpfValido(cpfDe(i)) || !cpfValido(cpfFalso())) { f++; console.log("FALHA gerado cpf", i); break; }
    if (!cnpjValido(cnpjDe(i)) || !cnpjValido(cnpjFalso())) { f++; console.log("FALHA gerado cnpj", i); break; }
  }
  console.log(f ? `FALHAS: ${f}` : "OK · 6 conhecidos + 8.000 gerados válidos");
  process.exit(f ? 1 : 0);
}
