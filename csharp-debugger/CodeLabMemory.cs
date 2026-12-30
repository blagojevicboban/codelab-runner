// This file is part of CodeLab runner, the interactive server of the CodeLab plugins for Moodle.
//
// CodeLab runner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
// License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
// version. It is distributed WITHOUT ANY WARRANTY; see <http://www.gnu.org/licenses/>.

// The memory view of a Step run of C#. netcoredbg gives no identity of an object, so this file is compiled into the
// program under the debugger, which calls it while the program is paused (lib/csmemory.js): Add...() or Array() for each
// variable, then Take() for the objects they reach, as JSON. The program itself never calls it, and it calls no code of
// the program: fields are read by reflection, only the collections of .NET (and classes that extend them) are enumerated.
#pragma warning disable
#nullable disable
namespace CodeLabRunner
{
    using global::System;
    using global::System.Collections;
    using global::System.Collections.Generic;
    using global::System.Globalization;
    using global::System.Reflection;
    using global::System.Runtime.CompilerServices;
    using global::System.Text;

    [global::System.Diagnostics.DebuggerNonUserCode]
    internal static class Memory
    {
        const int MaxObjects = 60, MaxItems = 50, MaxText = 60, MaxInside = 3, MaxAll = 200000;

        sealed class Number { public int Value; }

        static readonly ConditionalWeakTable<object, Number> ids = new ConditionalWeakTable<object, Number>();
        static int next;
        static List<object> order = new List<object>();
        static HashSet<int> known = new HashSet<int>();

        /** netcoredbg passes a value only to a parameter of exactly its type: a class, and arrays by their form. */
        public static string Add<T>(T o) { return Root(o); }
        public static string Add1<T>(T[] o) { return Root(o); }
        public static string Add2<T>(T[,] o) { return Root(o); }
        public static string Add3<T>(T[][] o) { return Root(o); }
        public static string Add4<T>(T[][][] o) { return Root(o); }

        // A generic call with an array of these types is refused by netcoredbg (0x80070057), one with the exact type is not.
        public static string Array(int[] o) { return Root(o); } public static string Array(int[,] o) { return Root(o); }
        public static string Array(int[][] o) { return Root(o); } public static string Array(int[][][] o) { return Root(o); }
        public static string Array(long[] o) { return Root(o); } public static string Array(long[,] o) { return Root(o); }
        public static string Array(long[][] o) { return Root(o); } public static string Array(long[][][] o) { return Root(o); }
        public static string Array(double[] o) { return Root(o); } public static string Array(double[,] o) { return Root(o); }
        public static string Array(double[][] o) { return Root(o); } public static string Array(double[][][] o) { return Root(o); }
        public static string Array(string[] o) { return Root(o); } public static string Array(string[,] o) { return Root(o); }
        public static string Array(string[][] o) { return Root(o); } public static string Array(string[][][] o) { return Root(o); }
        public static string Array(bool[] o) { return Root(o); } public static string Array(bool[,] o) { return Root(o); }
        public static string Array(bool[][] o) { return Root(o); } public static string Array(bool[][][] o) { return Root(o); }
        public static string Array(char[] o) { return Root(o); } public static string Array(char[,] o) { return Root(o); }
        public static string Array(char[][] o) { return Root(o); } public static string Array(char[][][] o) { return Root(o); }
        public static string Array(float[] o) { return Root(o); } public static string Array(float[,] o) { return Root(o); }
        public static string Array(float[][] o) { return Root(o); } public static string Array(float[][][] o) { return Root(o); }
        public static string Array(decimal[] o) { return Root(o); } public static string Array(decimal[,] o) { return Root(o); }
        public static string Array(decimal[][] o) { return Root(o); } public static string Array(decimal[][][] o) { return Root(o); }
        public static string Array(byte[] o) { return Root(o); } public static string Array(byte[,] o) { return Root(o); }
        public static string Array(byte[][] o) { return Root(o); } public static string Array(byte[][][] o) { return Root(o); }
        public static string Array(object[] o) { return Root(o); } public static string Array(object[,] o) { return Root(o); }
        public static string Array(object[][] o) { return Root(o); } public static string Array(object[][][] o) { return Root(o); }

        static string Root(object o)
        {
            var text = new StringBuilder();
            try { Ref(text, o, 0); } catch (Exception) { return ""; }
            return text.ToString();
        }

        /** The objects reached from the variables, nearest first, and a new start. */
        public static string Take()
        {
            var text = new StringBuilder("{");
            for (int i = 0; i < order.Count; i++) {
                text.Append(i == 0 ? "\"" : ",\"").Append(Id(order[i])).Append("\":");
                Node(text, order[i], 0);
            }
            order = new List<object>();
            known = new HashSet<int>();
            return text.Append('}').ToString();
        }

        static int Id(object o)
        {
            Number number;
            if (!ids.TryGetValue(o, out number)) {
                number = new Number { Value = ++next };
                ids.Add(o, number);
            }
            return number.Value;
        }

        /** A value: {"v": text}, {"r": id} of an object, or {"node": ...}, a structure drawn in its place. */
        static void Ref(StringBuilder text, object o, int inside)
        {
            string plain = text.Length > MaxAll ? "..." : Plain(o);
            if (plain == null && o.GetType().IsValueType) {
                if (inside < MaxInside) {
                    text.Append("{\"node\":");
                    Node(text, o, inside + 1);
                    text.Append('}');
                    return;
                }
                plain = "{" + Name(o.GetType()) + "}";
            }
            if (plain == null) {
                int id = Id(o);
                if (known.Contains(id) || order.Count < MaxObjects) {
                    if (known.Add(id)) {
                        order.Add(o);
                    }
                    text.Append("{\"r\":\"").Append(id).Append("\"}");
                    return;
                }
                plain = "{" + Name(o.GetType()) + "}";
            }
            text.Append("{\"v\":");
            Quote(text, plain);
            text.Append('}');
        }

        /** The text of a value without parts, or null for one with parts. */
        static string Plain(object o)
        {
            if (o == null) {
                return "null";
            }
            if (o is string s) {
                return "\"" + Cut(s) + "\"";
            }
            if (o is StringBuilder b) {
                return "\"" + Cut(b.ToString(0, Math.Min(b.Length, MaxText + 1))) + "\"";
            }
            if (o is char c) {
                return "'" + c + "'";
            }
            if (o is bool t) {
                return t ? "true" : "false";
            }
            Type type = o.GetType();
            if (type.IsEnum) {
                return o.ToString();
            }
            if (type.IsPrimitive || o is decimal) {
                return ((IFormattable) o).ToString(null, CultureInfo.InvariantCulture);
            }
            if (o is DateTime || o is TimeSpan || o is DateTimeOffset || o is Guid) {
                return ((IFormattable) o).ToString(null, CultureInfo.InvariantCulture);
            }
            // Other classes of .NET (Random, a delegate, a LINQ query that would run code of the program): by their name.
            if (o is Delegate || o is Type || (Library(type) && Collection(type) == null && !Tuple(type) && !Pair(type))) {
                return "{" + Name(type) + "}";
            }
            return null;
        }

        static string Cut(string s) { return s.Length > MaxText ? s.Substring(0, MaxText - 3) + "..." : s; }

        static bool Library(Type type)
        {
            string space = type.Namespace ?? "";
            return !type.IsArray && (space == "System" || space.StartsWith("System.") || space.StartsWith("Microsoft.")
                || space == "MySqlConnector" || space.StartsWith("MySqlConnector."));
        }

        static bool Tuple(Type type) { return type.Namespace == "System" && (type.Name.StartsWith("ValueTuple`") || type.Name.StartsWith("Tuple`")); }

        static bool Pair(Type type) { return type.Namespace == "System.Collections.Generic" && type.Name == "KeyValuePair`2"; }

        /** The collection of .NET that a type is or extends, or null. */
        static Type Collection(Type type)
        {
            for (Type t = type; t != null; t = t.BaseType) {
                if (t.IsArray) {
                    return t;
                }
                string space = t.Namespace ?? "";
                if ((space == "System.Collections" || space.StartsWith("System.Collections."))
                        && (typeof(IEnumerable).IsAssignableFrom(t) || t.Name == "PriorityQueue`2") && !t.Name.Contains("Enumerator")) {
                    return t;
                }
            }
            return null;
        }

        /** An object with its parts, as the memory view of tiny_codelab takes it: t type, k kind, n length, items. */
        static void Node(StringBuilder text, object o, int inside)
        {
            int start = text.Length;
            Type type = o.GetType();
            text.Append("{\"t\":");
            Quote(text, Name(type));
            try {
                Type collection = Collection(type);
                if (o is Array array && array.Rank > 1) {
                    Rows(text, array, 0, new int[array.Rank], inside);
                } else if (Tuple(type)) {
                    var parts = new List<object>();
                    var tuple = (ITuple) o;
                    for (int i = 0; i < tuple.Length; i++) {
                        parts.Add(tuple[i]);
                    }
                    Items(text, "tuple", parts, parts.Count, inside);
                } else if (collection != null && o is IDictionary dictionary) {
                    text.Append(",\"k\":\"dict\",\"n\":").Append(dictionary.Count).Append(",\"items\":[");
                    int i = 0;
                    foreach (DictionaryEntry entry in dictionary) {
                        if (i == MaxItems) {
                            break;
                        }
                        text.Append(i++ == 0 ? "[" : ",[");
                        Ref(text, entry.Key, inside);
                        text.Append(',');
                        Ref(text, entry.Value, inside);
                        text.Append(']');
                    }
                    text.Append("]}");
                } else if (collection != null) {
                    object all = collection.Name == "PriorityQueue`2" ? type.GetProperty("UnorderedItems").GetValue(o) : o;
                    var parts = new List<object>();
                    int count = 0;
                    foreach (object item in (IEnumerable) all) {
                        if (count++ < MaxItems) {
                            parts.Add(item);
                        } else if (count > 100000) {
                            break;
                        }
                    }
                    Items(text, collection.Name.Contains("Set`") ? "set" : "list", parts, count, inside);
                } else {
                    Fields(text, type, o, inside);
                }
            } catch (Exception) {
                text.Length = start;
                text.Append("{\"t\":");
                Quote(text, Name(type));
                text.Append(",\"k\":\"other\",\"n\":1,\"items\":[{\"v\":\"?\"}]}");
            }
        }

        static void Items(StringBuilder text, string kind, List<object> parts, int count, int inside)
        {
            text.Append(",\"k\":\"").Append(kind).Append("\",\"n\":").Append(count).Append(",\"items\":[");
            for (int i = 0; i < parts.Count; i++) {
                text.Append(i == 0 ? "" : ",");
                Ref(text, parts[i], inside);
            }
            text.Append("]}");
        }

        /** An array of several dimensions: rows drawn in their place. */
        static void Rows(StringBuilder text, Array array, int dimension, int[] at, int inside)
        {
            int length = array.GetLength(dimension);
            text.Append(",\"k\":\"list\",\"n\":").Append(length).Append(",\"items\":[");
            for (int i = 0; i < Math.Min(length, MaxItems); i++) {
                text.Append(i == 0 ? "" : ",");
                at[dimension] = i + array.GetLowerBound(dimension);
                if (dimension == array.Rank - 1) {
                    Ref(text, array.GetValue(at), inside);
                } else {
                    text.Append("{\"node\":{\"t\":\"array\"");
                    Rows(text, array, dimension + 1, at, inside);
                    text.Append('}');
                }
            }
            text.Append("]}");
        }

        /** The fields of an object, those of its base classes first; a property by its name. No getter is called. */
        static void Fields(StringBuilder text, Type type, object o, int inside)
        {
            var chain = new List<Type>();
            for (Type t = type; t != null && t != typeof(object) && t != typeof(ValueType) && !Library(t); t = t.BaseType) {
                chain.Insert(0, t);
            }
            var fields = new List<FieldInfo>();
            foreach (Type t in chain) {
                fields.AddRange(t.GetFields(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly));
            }
            text.Append(",\"k\":\"object\",\"n\":").Append(fields.Count).Append(",\"items\":[");
            for (int i = 0; i < Math.Min(fields.Count, MaxItems); i++) {
                string name = fields[i].Name;
                int end = name.IndexOf('>');
                text.Append(i == 0 ? "[{\"v\":" : ",[{\"v\":");
                // <Next>k__BackingField of a property, <X>i__Field of an anonymous type.
                Quote(text, name.StartsWith("<") && end > 1 ? name.Substring(1, end - 1) : name);
                text.Append("},");
                Ref(text, fields[i].GetValue(o), inside);
                text.Append(']');
            }
            text.Append("]}");
        }

        static readonly Dictionary<Type, string> Short = new Dictionary<Type, string> {
            [typeof(int)] = "int", [typeof(long)] = "long", [typeof(double)] = "double", [typeof(string)] = "string",
            [typeof(bool)] = "bool", [typeof(char)] = "char", [typeof(object)] = "object", [typeof(float)] = "float",
            [typeof(decimal)] = "decimal", [typeof(byte)] = "byte", [typeof(short)] = "short", [typeof(uint)] = "uint",
            [typeof(ulong)] = "ulong",
        };

        /** The name of a type as in the program: List<int>, int[], Node. */
        static string Name(Type type)
        {
            string name;
            if (Short.TryGetValue(type, out name)) {
                return name;
            }
            if (type.IsArray) {
                string forms = "";
                Type t = type;
                for (; t.IsArray; t = t.GetElementType()) {
                    forms += "[" + new string(',', t.GetArrayRank() - 1) + "]";
                }
                return Name(t) + forms;
            }
            if (Nullable.GetUnderlyingType(type) != null) {
                return Name(Nullable.GetUnderlyingType(type)) + "?";
            }
            name = type.Name;
            if (name.StartsWith("<>")) {
                return "object";
            }
            int tick = name.IndexOf('`');
            if (tick < 0) {
                return name;
            }
            var arguments = new List<string>();
            foreach (Type argument in type.GetGenericArguments()) {
                arguments.Add(Name(argument));
            }
            if (name.StartsWith("ValueTuple")) {
                return "(" + string.Join(", ", arguments) + ")";
            }
            return name.Substring(0, tick) + "<" + string.Join(", ", arguments) + ">";
        }

        /** A JSON string of ASCII letters only. */
        static void Quote(StringBuilder text, string s)
        {
            text.Append('"');
            foreach (char c in s) {
                if (c == '"' || c == '\\') {
                    text.Append('\\').Append(c);
                } else if (c < ' ' || c > '~') {
                    text.Append("\\u").Append(((int) c).ToString("x4", CultureInfo.InvariantCulture));
                } else {
                    text.Append(c);
                }
            }
            text.Append('"');
        }
    }
}
