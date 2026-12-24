import mongoose from 'mongoose';
import { now } from '../lib/clock.js';

const { Schema } = mongoose;
export const { ObjectId } = Schema.Types;

export const ref = (model) => ({ type: ObjectId, ref: model });
export const need = (type) =>
  typeof type === 'object' && type.type ? { ...type, required: true } : { type, required: true };
export const oneOf = (values, fallback) => ({
  type: String,
  enum: values,
  ...(fallback === undefined ? { required: true } : { default: fallback, required: true }),
});
export const integer = {
  type: Number,
  validate: { validator: Number.isInteger, message: '{PATH} must be whole' },
};
export const pointField = {
  type: new Schema(
    {
      type: { type: String, enum: ['Point'], required: true },
      coordinates: { type: [Number], required: true },
    },
    { _id: false },
  ),
};

/** @param {[object, object?][]} indexes */
export function define(name, collection, fields, indexes = [], options = {}) {
  const schema = new Schema(fields, {
    collection,
    // The app clock, so tests that move time see consistent dates.
    timestamps: { currentTime: now },
    versionKey: false,
    ...options,
  });
  for (const [keys, opts] of indexes) schema.index(keys, opts);
  return mongoose.models[name] ?? mongoose.model(name, schema);
}
