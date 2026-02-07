export const cosineTopK = (
  queryVec: number[],
  corpus: Iterable<[string, number[] | null | undefined]>,
  k = 5
): Array<[string, number]> => {
  const ids: string[] = [];
  const vecs: number[][] = [];
  for (const [id, vec] of corpus) {
    if (vec && vec.length) {
      ids.push(id);
      vecs.push(vec);
    }
  }
  if (!vecs.length) {
    return [];
  }
  const qNorm = Math.sqrt(queryVec.reduce((acc, v) => acc + v * v, 0)) + 1e-9;
  const scores = vecs.map((vec) => {
    const dot = vec.reduce((acc, v, idx) => acc + v * (queryVec[idx] ?? 0), 0);
    const vNorm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0)) + 1e-9;
    return dot / (vNorm * qNorm);
  });
  const indexed = scores.map((score, idx) => ({ idx, score }));
  indexed.sort((a, b) => b.score - a.score);
  const top = indexed.slice(0, Math.min(k, indexed.length));
  return top.map(({ idx, score }) => [ids[idx], score]);
};

export const queryCosine = (queryVec: number[], vecs: number[][]): Array<[number, number]> => {
  const qNorm = Math.sqrt(queryVec.reduce((acc, v) => acc + v * v, 0)) + 1e-9;
  const res: Array<[number, number]> = [];
  for (let i = 0; i < vecs.length; i += 1) {
    const vec = vecs[i];
    const dot = vec.reduce((acc, v, idx) => acc + v * (queryVec[idx] ?? 0), 0);
    const vNorm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0)) + 1e-9;
    res.push([i, dot / (vNorm * qNorm)]);
  }
  res.sort((a, b) => b[1] - a[1]);
  return res;
};
