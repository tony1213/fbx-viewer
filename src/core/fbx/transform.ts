import { Euler, MathUtils, Matrix4, Vector3, type EulerOrder } from 'three';

/** Transform properties of an FBX Model (Properties70), in the file's units and degrees. */
export interface TransformData {
  inheritType?: number;
  /** FBX RotationOrder enum (0 = eEulerXYZ …) */
  rotationOrder?: number;
  translation?: number[];
  preRotation?: number[];
  rotation?: number[];
  postRotation?: number[];
  scale?: number[];
  scalingOffset?: number[];
  scalingPivot?: number[];
  rotationOffset?: number[];
  rotationPivot?: number[];
}

/**
 * three.js intrinsic Euler order for an FBX (extrinsic) rotation order. SphericXYZ (6) cannot be expressed and
 * falls back to XYZ, as in three.js' FBXLoader.
 */
export function eulerOrder(order: number | undefined): EulerOrder {
  const orders: EulerOrder[] = ['ZYX', 'YZX', 'XZY', 'ZXY', 'YXZ', 'XYZ'];
  return orders[order ?? 0] ?? 'ZYX';
}

const tmpVec = new Vector3();
const tmpEuler = new Euler();

function rotationMatrix(degrees: number[], order: EulerOrder): Matrix4 {
  tmpEuler.set(MathUtils.degToRad(degrees[0]), MathUtils.degToRad(degrees[1]), MathUtils.degToRad(degrees[2]), order);
  return new Matrix4().makeRotationFromEuler(tmpEuler);
}

const translationMatrix = (v: number[] | undefined) => (v ? new Matrix4().setPosition(tmpVec.fromArray(v)) : new Matrix4());

/**
 * Local transform of an FBX model relative to its parent, ported from three.js' FBXLoader (generateTransform):
 * T · Roff · Rp · Rpre · R · Rpost⁻¹ · Rp⁻¹ · Soff · Sp · S · Sp⁻¹, combined with the parent's world matrix
 * according to the inherit type (RrSs, RSrs or Rrs). Pre/post rotations always use the default order.
 *
 * Ref: Autodesk FBX SDK, "Computing transformation matrix" (FbxNode transform pipeline).
 */
export function localMatrix(data: TransformData, parentLocal?: Matrix4, parentWorld?: Matrix4): Matrix4 {
  const inheritType = data.inheritType ?? 0;
  const lTranslationM = translationMatrix(data.translation);
  const defaultOrder = eulerOrder(0);
  const lPreRotationM = data.preRotation ? rotationMatrix(data.preRotation, defaultOrder) : new Matrix4();
  const lRotationM = data.rotation ? rotationMatrix(data.rotation, eulerOrder(data.rotationOrder)) : new Matrix4();
  const lPostRotationM = data.postRotation ? rotationMatrix(data.postRotation, defaultOrder).invert() : new Matrix4();
  const lScalingM = data.scale ? new Matrix4().scale(tmpVec.fromArray(data.scale)) : new Matrix4();
  const lScalingOffsetM = translationMatrix(data.scalingOffset);
  const lScalingPivotM = translationMatrix(data.scalingPivot);
  const lRotationOffsetM = translationMatrix(data.rotationOffset);
  const lRotationPivotM = translationMatrix(data.rotationPivot);

  const lParentLX = parentLocal ? parentLocal.clone() : new Matrix4();
  const lParentGX = parentWorld ? parentWorld.clone() : new Matrix4();

  const lLRM = lPreRotationM.clone().multiply(lRotationM).multiply(lPostRotationM);
  const lParentGRM = new Matrix4().extractRotation(lParentGX);
  const lParentTM = new Matrix4().copyPosition(lParentGX);
  const lParentGRSM = lParentTM.clone().invert().multiply(lParentGX);
  const lParentGSM = lParentGRM.clone().invert().multiply(lParentGRSM);
  const lLSM = lScalingM;

  const lGlobalRS = new Matrix4();
  if (inheritType === 0) {
    lGlobalRS.copy(lParentGRM).multiply(lLRM).multiply(lParentGSM).multiply(lLSM);
  } else if (inheritType === 1) {
    lGlobalRS.copy(lParentGRM).multiply(lParentGSM).multiply(lLRM).multiply(lLSM);
  } else {
    const lParentLSM = new Matrix4().scale(new Vector3().setFromMatrixScale(lParentLX));
    const lParentGSMNoLocal = lParentGSM.clone().multiply(lParentLSM.clone().invert());
    lGlobalRS.copy(lParentGRM).multiply(lLRM).multiply(lParentGSMNoLocal).multiply(lLSM);
  }

  const lRotationPivotMInv = lRotationPivotM.clone().invert();
  const lScalingPivotMInv = lScalingPivotM.clone().invert();
  let lTransform = lTranslationM
    .clone()
    .multiply(lRotationOffsetM)
    .multiply(lRotationPivotM)
    .multiply(lPreRotationM)
    .multiply(lRotationM)
    .multiply(lPostRotationM)
    .multiply(lRotationPivotMInv)
    .multiply(lScalingOffsetM)
    .multiply(lScalingPivotM)
    .multiply(lScalingM)
    .multiply(lScalingPivotMInv);

  const lLocalTWithAllPivotAndOffsetInfo = new Matrix4().copyPosition(lTransform);
  const lGlobalTranslation = lParentGX.clone().multiply(lLocalTWithAllPivotAndOffsetInfo);
  const lGlobalT = new Matrix4().copyPosition(lGlobalTranslation);

  lTransform = lGlobalT.clone().multiply(lGlobalRS);
  // from global back to local
  lTransform.premultiply(lParentGX.invert());
  return lTransform;
}

/** The geometric (offset) transform of a model: applied to its geometry only, not inherited by children. */
export function geometricMatrix(translation: number[] | null, rotationDeg: number[] | null, scale: number[] | null, rotationOrder?: number): Matrix4 | null {
  if (!translation && !rotationDeg && !scale) return null;
  const m = localMatrix({
    translation: translation ?? undefined,
    rotation: rotationDeg ?? undefined,
    scale: scale ?? undefined,
    rotationOrder,
  });
  return isIdentity(m) ? null : m;
}

export function isIdentity(m: Matrix4, eps = 1e-12): boolean {
  const e = m.elements;
  for (let i = 0; i < 16; i++) if (Math.abs(e[i] - (i % 5 === 0 ? 1 : 0)) > eps) return false;
  return true;
}
