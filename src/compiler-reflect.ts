import * as ast from "typescript/ast";
import {TypeFlags as F, TypeFormatFlags, SymbolFlags,ObjectFlags,isObjectType, SignatureKind, isUnionType, isIntersectionType,isTypeReference,isLiteralType,type Checker,type Type} from "typescript/sync";
import type {ReflectedKind,ReflectedType,ReflectedField} from "./compiler-types.ts";

function classify(c:Checker,t:Type):ReflectedKind {
  if(t.id===c.getBooleanType().id)return "boolean";
  if(isLiteralType(t))return "literal";
  if(isUnionType(t))return "union"; if(isIntersectionType(t))return "intersection";
  const primitives:readonly (readonly [F,ReflectedKind])[]=[
    [F.String,"string"],[F.Number,"number"],[F.Boolean,"boolean"],[F.BigInt,"bigint"],[F.ESSymbol,"symbol"],[F.Null,"null"],[F.Undefined,"undefined"],[F.Void,"void"],[F.Never,"never"],[F.Any,"any"],[F.Unknown,"unknown"]
  ];
  for(const [flag,kind] of primitives)if(t.flags&flag)return kind;
  if(c.isTupleType(t))return "tuple"; if(c.isArrayType(t))return "array";
  if(c.getSignaturesOfType(t,SignatureKind.Call).length)return "function";
  return t.flags&F.Object?"object":"other";
}
/** Construct only the portion of a potentially cyclic TypeScript type graph the macro reads. */
export function reflect(c:Checker,root:Type,site:ast.Node,spelling?:string):ReflectedType {
 const cache=new Map<number,ReflectedType>();
 function view(t:Type,syntax?:string):ReflectedType {
  const seen=cache.get(t.id); if(seen)return seen;
  const kind=classify(c,t);
  let fields:readonly ReflectedField[]|undefined,members:readonly ReflectedType[]|undefined;
  const name=c.typeToString(t,site,TypeFormatFlags.NoTruncation);
  const r:ReflectedType=Object.freeze({
    name,syntax:syntax??name,kind,value:isLiteralType(t)?t.value:undefined,
    get finiteRecord():boolean {
      if(kind!=="object"||!isObjectType(t)||(t.objectFlags&ObjectFlags.Class)
        ||c.getSignaturesOfType(t,SignatureKind.Construct).length||c.getIndexInfosOfType(t).length)return false;
      const properties=c.getPropertiesOfType(t);
      return !!properties.length&&properties.every(p=>p.declarations.length>0&&p.declarations.every(handle=>{
        const decl=handle.resolve(); return !!decl&&(ast.isPropertySignatureDeclaration(decl)||ast.isPropertyAssignment(decl))&&!ast.isComputedPropertyName(decl.name);
      }));
    },
    get fields():readonly ReflectedField[] {
      if(fields)return fields;
      if(!["object","intersection","union","function"].includes(kind))return fields=Object.freeze([]);
      return fields=Object.freeze(c.getPropertiesOfType(t).map(p=>{
        const v=c.getTypeOfPropertyOfType(t,p.name);
        if(!v)throw Error("Unable to reflect property "+p.name);
        const type=view(v); return Object.freeze({name:p.name,kind:type.kind,type,optional:!!(p.flags&SymbolFlags.Optional)});
      }));
    },
    get members():readonly ReflectedType[] {
      if(members)return members;
      const parts:readonly Type[] = isUnionType(t)||isIntersectionType(t)?t.getTypes():isTypeReference(t)&&["array","tuple"].includes(kind)?c.getTypeArguments(t):[];
      return members=Object.freeze(parts.map(v=>view(v)));
    },
  });
  cache.set(t.id,r); return r;
 }
 return view(root,spelling);
}
