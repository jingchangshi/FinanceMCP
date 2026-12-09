/**
 * Zero-dependency TypeScript Ward-linkage Variance HRP allocator with
 * Bar-Joseph Optimal Leaf Ordering, single-asset cap, defensive overflow,
 * and L1 deadband check. Designed for < 1e-10 numerical parity with skfolio==1.0.6.
 *
 * Pure L3 leaf module (no imports).
 */

export interface HrpAllocationInput {
  assets: readonly string[];
  /** Row-major [T][N] finite daily returns matching `assets` column order. */
  returnsMatrix: readonly (readonly number[])[];
  maxAssetWeight: number;
  defensiveKey: string;
  currentWeights?: Readonly<Record<string, number>>;
  deadband?: number;
}

export interface HrpAllocationResult {
  orderedAssets: string[];
  rawWeights: Record<string, number>;
  targetWeights: Record<string, number>;
  defensiveOverflowWeight: number;
  l1Distance: number;
  rebalanceTriggered: boolean;
}

interface LinkageNode {
  id: number;
  left: number;
  right: number;
  dist: number;
  count: number;
}

const CLIPPING_EIG_MIN = 1e-13;

function validateReturns(assets: readonly string[], matrix: readonly (readonly number[])[]): void {
  if (!assets.length) throw new Error('hrpAllocator: assets must be non-empty');
  if (!matrix.length) throw new Error('hrpAllocator: returnsMatrix must be non-empty');
  if (assets.length > 1 && matrix.length < 2) {
    throw new Error('hrpAllocator: requires at least 2 observations for covariance');
  }
  const cols = assets.length;
  for (let t = 0; t < matrix.length; t++) {
    const row = matrix[t];
    if (!row || row.length !== cols) {
      throw new Error(`hrpAllocator: row ${t} length mismatch (expected ${cols})`);
    }
    for (let j = 0; j < cols; j++) {
      if (!Number.isFinite(row[j])) {
        throw new Error(`hrpAllocator: non-finite return at [${t}][${j}]`);
      }
    }
  }
}

export function sampleCovariance(matrix: readonly (readonly number[])[]): number[][] {
  const rows = matrix.length;
  const cols = matrix[0].length;
  const means = new Array<number>(cols).fill(0);
  for (let t = 0; t < rows; t++) {
    for (let j = 0; j < cols; j++) means[j] += matrix[t][j];
  }
  for (let j = 0; j < cols; j++) means[j] /= rows;

  const denom = Math.max(1, rows - 1);
  const cov: number[][] = Array.from({ length: cols }, () => new Array<number>(cols).fill(0));
  for (let i = 0; i < cols; i++) {
    for (let j = i; j < cols; j++) {
      let sum = 0;
      for (let t = 0; t < rows; t++) {
        sum += (matrix[t][i] - means[i]) * (matrix[t][j] - means[j]);
      }
      const val = sum / denom;
      cov[i][j] = val;
      cov[j][i] = val;
    }
  }
  return cov;
}

function isPositiveDefiniteCholesky(mat: readonly (readonly number[])[]): boolean {
  const n = mat.length;
  const L: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = mat[i][j];
      for (let k = 0; k < j; k++) sum -= L[i][k] * L[j][k];
      if (i === j) {
        if (!Number.isFinite(sum) || sum <= 0) return false;
        L[i][j] = Math.sqrt(sum);
      } else {
        L[i][j] = sum / L[j][j];
      }
    }
  }
  return true;
}

/** Symmetric Jacobi eigendecomposition for small dense correlation matrices. */
function jacobiEigenSymmetric(mat: readonly (readonly number[])[]): { values: number[]; vectors: number[][] } {
  const n = mat.length;
  const A = mat.map(row => [...row]);
  const V: number[][] = Array.from({ length: n }, (_, i) => {
    const r = new Array<number>(n).fill(0);
    r[i] = 1;
    return r;
  });

  const maxIter = 100 * n * n;
  for (let iter = 0; iter < maxIter; iter++) {
    let p = 0;
    let q = 1;
    let maxOff = 0;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const val = Math.abs(A[i][j]);
        if (val > maxOff) {
          maxOff = val;
          p = i;
          q = j;
        }
      }
    }
    if (maxOff <= 1e-15) break;

    const app = A[p][p];
    const aqq = A[q][q];
    const apq = A[p][q];
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0
      ? 1 / (tau + Math.sqrt(1 + tau * tau))
      : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;

    A[p][p] = app - t * apq;
    A[q][q] = aqq + t * apq;
    A[p][q] = 0;
    A[q][p] = 0;

    for (let r = 0; r < n; r++) {
      if (r === p || r === q) continue;
      const arp = A[r][p];
      const arq = A[r][q];
      const newArp = c * arp - s * arq;
      const newArq = s * arp + c * arq;
      A[r][p] = newArp;
      A[p][r] = newArp;
      A[r][q] = newArq;
      A[q][r] = newArq;
    }

    for (let r = 0; r < n; r++) {
      const vrp = V[r][p];
      const vrq = V[r][q];
      V[r][p] = c * vrp - s * vrq;
      V[r][q] = s * vrp + c * vrq;
    }
  }

  return {
    values: A.map((row, i) => row[i]),
    vectors: V,
  };
}

function nearestPdCovariance(cov: readonly (readonly number[])[]): number[][] {
  const n = cov.length;
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(cov[i][i]) || !(cov[i][i] > 0)) {
      throw new Error('hrpAllocator: asset variances must be strictly positive');
    }
  }
  if (isPositiveDefiniteCholesky(cov)) {
    return cov.map(row => [...row]);
  }

  const std = cov.map((row, i) => Math.sqrt(row[i]));
  const corr: number[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => {
      if (i === j) return 1;
      return 0.5 * (cov[i][j] / (std[i] * std[j]) + cov[j][i] / (std[j] * std[i]));
    }),
  );

  const { values, vectors } = jacobiEigenSymmetric(corr);
  const clippedVals = values.map(v => Math.max(v, CLIPPING_EIG_MIN));
  const clipped: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      let sum = 0;
      for (let k = 0; k < n; k++) {
        sum += vectors[i][k] * clippedVals[k] * vectors[j][k];
      }
      clipped[i][j] = sum;
      clipped[j][i] = sum;
    }
  }

  const clippedStd = clipped.map((row, i) => Math.sqrt(Math.max(row[i], CLIPPING_EIG_MIN)));
  const covPd: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      const corrPd = i === j ? 1 : clipped[i][j] / (clippedStd[i] * clippedStd[j]);
      const val = corrPd * std[i] * std[j];
      covPd[i][j] = val;
      covPd[j][i] = val;
    }
  }
  return covPd;
}

export function pearsonCorrelationDistance(cov: readonly (readonly number[])[]): number[][] {
  const n = cov.length;
  const std = cov.map((row, i) => Math.sqrt(row[i]));
  const dist: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const corr = Math.max(-1, Math.min(1, cov[i][j] / (std[i] * std[j])));
      const clamped = Math.max(0, Math.min(1, 0.5 * (1 - corr)));
      const d = Math.sqrt(clamped);
      dist[i][j] = d;
      dist[j][i] = d;
    }
  }
  return dist;
}

export function wardLinkage(distanceMatrix: readonly (readonly number[])[]): LinkageNode[] {
  const n = distanceMatrix.length;
  if (n <= 1) return [];

  const totalNodes = 2 * n - 1;
  const dist: number[][] = Array.from({ length: totalNodes }, () => new Array<number>(totalNodes).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) dist[i][j] = distanceMatrix[i][j];
  }

  const active = new Array<boolean>(totalNodes).fill(false);
  const sizes = new Array<number>(totalNodes).fill(0);
  for (let i = 0; i < n; i++) {
    active[i] = true;
    sizes[i] = 1;
  }

  const nodes: LinkageNode[] = [];
  for (let step = 0; step < n - 1; step++) {
    let bestA = -1;
    let bestB = -1;
    let bestDist = Infinity;

    for (let i = 0; i < n + step; i++) {
      if (!active[i]) continue;
      for (let j = i + 1; j < n + step; j++) {
        if (!active[j]) continue;
        const d = dist[i][j];
        if (d < bestDist) {
          bestDist = d;
          bestA = i;
          bestB = j;
        }
      }
    }

    const newId = n + step;
    const na = sizes[bestA];
    const nb = sizes[bestB];
    const nab = na + nb;
    nodes.push({ id: newId, left: bestA, right: bestB, dist: bestDist, count: nab });

    for (let c = 0; c < newId; c++) {
      if (!active[c] || c === bestA || c === bestB) continue;
      const nc = sizes[c];
      const dac = dist[bestA][c];
      const dbc = dist[bestB][c];
      const dNew = Math.sqrt(
        Math.max(0, ((na + nc) * dac * dac + (nb + nc) * dbc * dbc - nc * bestDist * bestDist) / (nab + nc)),
      );
      dist[newId][c] = dNew;
      dist[c][newId] = dNew;
    }

    active[bestA] = false;
    active[bestB] = false;
    active[newId] = true;
    sizes[newId] = nab;
  }

  return nodes;
}

/**
 * Bar-Joseph, Gifford, Jaakkola (2001) optimal leaf ordering matching
 * `scipy.cluster.hierarchy.optimal_leaf_ordering` (used by `skfolio==1.0.6`)
 * to machine epsilon.
 */
export function optimalLeafOrdering(
  n: number,
  linkageNodes: readonly LinkageNode[],
  distanceMatrix: readonly (readonly number[])[],
): number[] {
  if (n <= 0) return [];
  if (n === 1) return [0];

  const leavesByNode: number[][] = Array.from({ length: 2 * n - 1 }, () => []);
  for (let i = 0; i < n; i++) leavesByNode[i] = [i];

  type EndpointState = {
    cost: number;
    swap: boolean;
    mL: number;
    mR: number;
  };
  const dp: Map<string, EndpointState>[] = Array.from({ length: 2 * n - 1 }, () => new Map());
  const pairKey = (u: number, w: number) => `${u}:${w}`;

  dp.forEach((m, i) => {
    if (i < n) m.set(pairKey(i, i), { cost: 0, swap: false, mL: i, mR: i });
  });

  const nodeById = new Map<number, LinkageNode>();
  const internalBest = new Map<number, { u: number; w: number }>();

  for (const node of linkageNodes) {
    nodeById.set(node.id, node);
    const L = node.left;
    const R = node.right;
    const leavesL = leavesByNode[L];
    const leavesR = leavesByNode[R];
    leavesByNode[node.id] = [...leavesL, ...leavesR];

    // Precompute best bridge from u in L to mR in R across all mL in L
    const bestFromL = new Map<string, { val: number; mL: number }>();
    for (const u of leavesL) {
      for (const mR of leavesR) {
        let bestVal = Infinity;
        let bestML = leavesL[0];
        for (const mL of leavesL) {
          if (leavesL.length > 1 && u === mL) continue;
          const leftEntry = dp[L].get(pairKey(u, mL));
          if (!leftEntry) continue;
          const candidate = leftEntry.cost + distanceMatrix[mL][mR];
          if (candidate < bestVal) {
            bestVal = candidate;
            bestML = mL;
          }
        }
        bestFromL.set(pairKey(u, mR), { val: bestVal, mL: bestML });
      }
    }

    // Combine with R to populate (u in L, w in R) and symmetric (w in R, u in L)
    let bestNodeCost = Infinity;
    let bestNodeU = leavesL[0];
    let bestNodeW = leavesR[0];
    for (const u of leavesL) {
      for (const w of leavesR) {
        let bestCost = Infinity;
        let bestML = leavesL[0];
        let bestMR = leavesR[0];
        for (const mR of leavesR) {
          if (leavesR.length > 1 && mR === w) continue;
          const bridge = bestFromL.get(pairKey(u, mR));
          const rightEntry = dp[R].get(pairKey(mR, w));
          if (!bridge || !rightEntry) continue;
          const candidate = bridge.val + rightEntry.cost;
          if (candidate < bestCost) {
            bestCost = candidate;
            bestML = bridge.mL;
            bestMR = mR;
          }
        }
        dp[node.id].set(pairKey(u, w), { cost: bestCost, swap: false, mL: bestML, mR: bestMR });
        dp[node.id].set(pairKey(w, u), { cost: bestCost, swap: true, mL: bestML, mR: bestMR });
        if (bestCost < bestNodeCost) {
          bestNodeCost = bestCost;
          bestNodeU = u;
          bestNodeW = w;
        }
      }
    }
    internalBest.set(node.id, { u: bestNodeU, w: bestNodeW });
  }

  function reconstruct(nodeId: number, leftLeaf: number, rightLeaf: number): number[] {
    if (nodeId < n) return [nodeId];
    const node = nodeById.get(nodeId)!;
    const state = dp[nodeId].get(pairKey(leftLeaf, rightLeaf));
    const best = internalBest.get(nodeId)!;
    const bestState = dp[nodeId].get(pairKey(best.u, best.w));
    if (!state || !bestState) {
      throw new Error(`hrpAllocator: missing OLO state for node ${nodeId} (${leftLeaf}, ${rightLeaf})`);
    }
    // SciPy's Cython identify_swaps decides whether nodeId swaps using (leftLeaf, rightLeaf)
    // passed from the parent, while descending into children with nodeId's optimal endpoints.
    if (!state.swap) {
      return [
        ...reconstruct(node.left, best.u, bestState.mL),
        ...reconstruct(node.right, bestState.mR, best.w),
      ];
    }
    return [
      ...reconstruct(node.right, best.w, bestState.mR),
      ...reconstruct(node.left, bestState.mL, best.u),
    ];
  }

  const rootId = 2 * n - 2;
  const rootBest = internalBest.get(rootId)!;
  return reconstruct(rootId, rootBest.u, rootBest.w);
}

export function recursiveBisectionVariance(
  cov: readonly (readonly number[])[],
  sortedOrder: readonly number[],
): number[] {
  const n = cov.length;
  const weights = new Array<number>(n).fill(1);
  let clusters: number[][] = [[...sortedOrder]];

  const clusterVariance = (ids: readonly number[]): number => {
    const invW = ids.map(id => 1 / cov[id][id]);
    const invSum = invW.reduce((acc, v) => acc + v, 0);
    const normW = invW.map(v => v / invSum);
    let variance = 0;
    for (let i = 0; i < ids.length; i++) {
      for (let j = 0; j < ids.length; j++) {
        variance += normW[i] * cov[ids[i]][ids[j]] * normW[j];
      }
    }
    return variance;
  };

  while (clusters.length > 0) {
    const nextClusters: number[][] = [];
    for (const cluster of clusters) {
      if (cluster.length <= 1) continue;
      const mid = Math.floor(cluster.length / 2);
      const left = cluster.slice(0, mid);
      const right = cluster.slice(mid);
      nextClusters.push(left, right);

      const leftVar = clusterVariance(left);
      const rightVar = clusterVariance(right);
      const totalVar = leftVar + rightVar;
      if (!(totalVar > 0) || !Number.isFinite(totalVar)) {
        throw new Error('hrpAllocator: cluster variances must sum to a positive finite value');
      }
      const alpha = 1 - leftVar / totalVar;
      for (const id of left) weights[id] *= alpha;
      for (const id of right) weights[id] *= 1 - alpha;
    }
    clusters = nextClusters;
  }

  const clipped = weights.map(w => Math.max(0, w));
  const total = clipped.reduce((acc, v) => acc + v, 0);
  if (!(total > 0) || !Number.isFinite(total)) {
    throw new Error('hrpAllocator: invalid weight sum');
  }
  return clipped.map(w => w / total);
}

export function computeHrpCap35Allocation(input: HrpAllocationInput): HrpAllocationResult {
  const { assets, returnsMatrix, maxAssetWeight, defensiveKey } = input;
  validateReturns(assets, returnsMatrix);
  if (!(maxAssetWeight > 0 && maxAssetWeight <= 1)) {
    throw new Error(`hrpAllocator: maxAssetWeight must be in (0, 1], got ${maxAssetWeight}`);
  }
  if (!defensiveKey || !defensiveKey.trim()) {
    throw new Error('hrpAllocator: defensiveKey must be non-empty');
  }
  if (assets.includes(defensiveKey)) {
    throw new Error(`hrpAllocator: defensiveKey ${defensiveKey} must not be in risk assets`);
  }

  const rawWeights: Record<string, number> = {};
  let orderedAssets: string[];

  if (assets.length === 1) {
    rawWeights[assets[0]] = 1.0;
    orderedAssets = [assets[0]];
  } else {
    const rawCov = sampleCovariance(returnsMatrix);
    for (let i = 0; i < assets.length; i++) {
      if (!Number.isFinite(rawCov[i][i]) || !(rawCov[i][i] > 0)) {
        throw new Error(`hrpAllocator: non-positive variance for ${assets[i]}`);
      }
    }
    const covPd = nearestPdCovariance(rawCov);
    const dist = pearsonCorrelationDistance(rawCov);
    const linkage = wardLinkage(dist);
    const order = optimalLeafOrdering(assets.length, linkage, dist);
    orderedAssets = order.map(idx => assets[idx]);
    const weightsArr = recursiveBisectionVariance(covPd, order);
    for (let i = 0; i < assets.length; i++) {
      rawWeights[assets[i]] = weightsArr[i];
    }
  }

  const targetWeights: Record<string, number> = {};
  let sumCapped = 0;
  for (const asset of assets) {
    const capped = Math.min(rawWeights[asset], maxAssetWeight);
    targetWeights[asset] = capped;
    sumCapped += capped;
  }
  const defensiveOverflowWeight = Math.max(0, 1 - sumCapped);
  targetWeights[defensiveKey] = defensiveOverflowWeight;

  const currentWeights = input.currentWeights ?? {};
  const allKeys = new Set([...Object.keys(currentWeights), ...Object.keys(targetWeights)]);
  let l1Distance = 0;
  for (const key of allKeys) {
    l1Distance += Math.abs((targetWeights[key] ?? 0) - (currentWeights[key] ?? 0));
  }
  const deadband = input.deadband ?? 0.05;
  const rebalanceTriggered = l1Distance >= deadband - 1e-12;

  return {
    orderedAssets,
    rawWeights,
    targetWeights,
    defensiveOverflowWeight,
    l1Distance,
    rebalanceTriggered,
  };
}
