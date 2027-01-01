import { AsyncLocalStorage } from "node:async_hooks";
import type { Context } from "./context.js";

export const createContext = <T>(): Context<T> => new AsyncLocalStorage<T>();
