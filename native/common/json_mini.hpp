#pragma once

#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <map>
#include <sstream>
#include <string>
#include <string_view>
#include <vector>

namespace nemc_cinema::json {

enum class Type { Null, Bool, Number, String, Array, Object };

struct Value {
    Type type = Type::Null;
    bool boolVal = false;
    double numVal = 0.0;
    bool isInt = false;
    int64_t intVal = 0;
    std::string strVal;
    std::vector<Value> arrVal;
    std::map<std::string, Value> objVal;

    static Value makeNull() { return Value{}; }
    static Value makeBool(bool b) {
        Value v;
        v.type = Type::Bool;
        v.boolVal = b;
        return v;
    }
    static Value makeInt(int64_t n) {
        Value v;
        v.type = Type::Number;
        v.isInt = true;
        v.intVal = n;
        v.numVal = static_cast<double>(n);
        return v;
    }
    static Value makeNumber(double d) {
        Value v;
        v.type = Type::Number;
        v.isInt = false;
        v.numVal = std::isfinite(d) ? d : 0.0;
        v.intVal = static_cast<int64_t>(v.numVal);
        return v;
    }
    static Value makeString(std::string s) {
        Value v;
        v.type = Type::String;
        v.strVal = std::move(s);
        return v;
    }
    static Value makeArray() {
        Value v;
        v.type = Type::Array;
        return v;
    }
    static Value makeObject() {
        Value v;
        v.type = Type::Object;
        return v;
    }

    bool isObject() const noexcept { return type == Type::Object; }
    bool isString() const noexcept { return type == Type::String; }
    bool isNumber() const noexcept { return type == Type::Number; }
    bool isBool() const noexcept { return type == Type::Bool; }

    bool has(const std::string& key) const {
        return type == Type::Object && objVal.find(key) != objVal.end();
    }

    const Value* get(const std::string& key) const {
        if (type != Type::Object) return nullptr;
        auto it = objVal.find(key);
        return it == objVal.end() ? nullptr : &it->second;
    }

    std::string getString(const std::string& key, const std::string& def = "") const {
        const Value* v = get(key);
        return (v && v->type == Type::String) ? v->strVal : def;
    }

    int64_t getInt(const std::string& key, int64_t def = 0) const {
        const Value* v = get(key);
        if (!v || v->type != Type::Number) return def;
        return v->isInt ? v->intVal : static_cast<int64_t>(v->numVal);
    }

    double getDouble(const std::string& key, double def = 0.0) const {
        const Value* v = get(key);
        if (!v || v->type != Type::Number) return def;
        return v->numVal;
    }

    bool getBool(const std::string& key, bool def = false) const {
        const Value* v = get(key);
        return (v && v->type == Type::Bool) ? v->boolVal : def;
    }

    Value& operator[](const std::string& key) {
        if (type != Type::Object) {
            type = Type::Object;
            objVal.clear();
        }
        return objVal[key];
    }
};

inline std::string escapeString(std::string_view s) {
    std::string out;
    out.reserve(s.size() + 2);
    out.push_back('"');
    for (unsigned char c : s) {
        switch (c) {
        case '"':  out += "\\\""; break;
        case '\\': out += "\\\\"; break;
        case '\b': out += "\\b"; break;
        case '\f': out += "\\f"; break;
        case '\n': out += "\\n"; break;
        case '\r': out += "\\r"; break;
        case '\t': out += "\\t"; break;
        default:
            if (c < 0x20) {
                char buf[8];
                std::snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned>(c));
                out += buf;
            } else {
                out.push_back(static_cast<char>(c));
            }
            break;
        }
    }
    out.push_back('"');
    return out;
}

inline void dumpTo(const Value& v, std::string& out) {
    switch (v.type) {
    case Type::Null:
        out += "null";
        break;
    case Type::Bool:
        out += v.boolVal ? "true" : "false";
        break;
    case Type::Number:
        if (v.isInt) {
            out += std::to_string(v.intVal);
        } else {
            char buf[64];
            std::snprintf(buf, sizeof(buf), "%.6g", std::isfinite(v.numVal) ? v.numVal : 0.0);
            out += buf;
        }
        break;
    case Type::String:
        out += escapeString(v.strVal);
        break;
    case Type::Array:
        out.push_back('[');
        for (size_t i = 0; i < v.arrVal.size(); ++i) {
            if (i > 0) out.push_back(',');
            dumpTo(v.arrVal[i], out);
        }
        out.push_back(']');
        break;
    case Type::Object:
        out.push_back('{');
        bool first = true;
        for (const auto& kv : v.objVal) {
            if (!first) out.push_back(',');
            first = false;
            out += escapeString(kv.first);
            out.push_back(':');
            dumpTo(kv.second, out);
        }
        out.push_back('}');
        break;
    }
}

inline std::string dump(const Value& v) {
    std::string out;
    out.reserve(256);
    dumpTo(v, out);
    return out;
}

class Parser {
public:
    explicit Parser(std::string_view input) : mInput(input) {}

    bool parse(Value& out) {
        skipWs();
        if (!parseValue(out)) return false;
        skipWs();
        return mPos == mInput.size();
    }

private:
    std::string_view mInput;
    size_t mPos = 0;
    int mDepth = 0;

    void skipWs() {
        while (mPos < mInput.size()) {
            char c = mInput[mPos];
            if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
                ++mPos;
            } else {
                break;
            }
        }
    }

    bool parseValue(Value& out) {
        if (mDepth > 64) return false;
        skipWs();
        if (mPos >= mInput.size()) return false;
        char c = mInput[mPos];
        if (c == '{') return parseObject(out);
        if (c == '[') return parseArray(out);
        if (c == '"') {
            std::string s;
            if (!parseString(s)) return false;
            out = Value::makeString(std::move(s));
            return true;
        }
        if (c == 't' && mInput.substr(mPos, 4) == "true") {
            mPos += 4;
            out = Value::makeBool(true);
            return true;
        }
        if (c == 'f' && mInput.substr(mPos, 5) == "false") {
            mPos += 5;
            out = Value::makeBool(false);
            return true;
        }
        if (c == 'n' && mInput.substr(mPos, 4) == "null") {
            mPos += 4;
            out = Value::makeNull();
            return true;
        }
        if (c == '-' || (c >= '0' && c <= '9')) {
            return parseNumber(out);
        }
        return false;
    }

    static void appendUtf8(std::string& out, uint32_t cp) {
        if (cp <= 0x7F) {
            out.push_back(static_cast<char>(cp));
        } else if (cp <= 0x7FF) {
            out.push_back(static_cast<char>(0xC0 | ((cp >> 6) & 0x1F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else if (cp <= 0xFFFF) {
            out.push_back(static_cast<char>(0xE0 | ((cp >> 12) & 0x0F)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else {
            out.push_back(static_cast<char>(0xF0 | ((cp >> 18) & 0x07)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        }
    }

    bool parseHex4(uint32_t& out) {
        if (mPos + 4 > mInput.size()) return false;
        uint32_t val = 0;
        for (int i = 0; i < 4; ++i) {
            char c = mInput[mPos++];
            val <<= 4;
            if (c >= '0' && c <= '9') val |= static_cast<uint32_t>(c - '0');
            else if (c >= 'a' && c <= 'f') val |= static_cast<uint32_t>(c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') val |= static_cast<uint32_t>(c - 'A' + 10);
            else return false;
        }
        out = val;
        return true;
    }

    bool parseString(std::string& out) {
        if (mPos >= mInput.size() || mInput[mPos] != '"') return false;
        ++mPos;
        out.clear();
        while (mPos < mInput.size()) {
            char c = mInput[mPos++];
            if (c == '"') return true;
            if (static_cast<unsigned char>(c) < 0x20) return false;
            if (c == '\\') {
                if (mPos >= mInput.size()) return false;
                char esc = mInput[mPos++];
                switch (esc) {
                case '"':  out.push_back('"'); break;
                case '\\': out.push_back('\\'); break;
                case '/':  out.push_back('/'); break;
                case 'b':  out.push_back('\b'); break;
                case 'f':  out.push_back('\f'); break;
                case 'n':  out.push_back('\n'); break;
                case 'r':  out.push_back('\r'); break;
                case 't':  out.push_back('\t'); break;
                case 'u': {
                    uint32_t cp = 0;
                    if (!parseHex4(cp)) return false;
                    if (cp >= 0xD800 && cp <= 0xDBFF) {
                        if (mPos + 2 <= mInput.size() && mInput[mPos] == '\\' && mInput[mPos + 1] == 'u') {
                            mPos += 2;
                            uint32_t low = 0;
                            if (!parseHex4(low) || low < 0xDC00 || low > 0xDFFF) return false;
                            cp = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
                        }
                    }
                    appendUtf8(out, cp);
                    break;
                }
                default:
                    return false;
                }
            } else {
                out.push_back(c);
            }
        }
        return false;
    }

    bool parseNumber(Value& out) {
        size_t start = mPos;
        bool isFloat = false;
        if (mPos < mInput.size() && mInput[mPos] == '-') ++mPos;
        if (mPos >= mInput.size() || mInput[mPos] < '0' || mInput[mPos] > '9') return false;
        if (mInput[mPos] == '0') {
            ++mPos;
        } else {
            while (mPos < mInput.size() && mInput[mPos] >= '0' && mInput[mPos] <= '9') ++mPos;
        }
        if (mPos < mInput.size() && mInput[mPos] == '.') {
            isFloat = true;
            ++mPos;
            if (mPos >= mInput.size() || mInput[mPos] < '0' || mInput[mPos] > '9') return false;
            while (mPos < mInput.size() && mInput[mPos] >= '0' && mInput[mPos] <= '9') ++mPos;
        }
        if (mPos < mInput.size() && (mInput[mPos] == 'e' || mInput[mPos] == 'E')) {
            isFloat = true;
            ++mPos;
            if (mPos < mInput.size() && (mInput[mPos] == '+' || mInput[mPos] == '-')) ++mPos;
            if (mPos >= mInput.size() || mInput[mPos] < '0' || mInput[mPos] > '9') return false;
            while (mPos < mInput.size() && mInput[mPos] >= '0' && mInput[mPos] <= '9') ++mPos;
        }
        std::string token(mInput.substr(start, mPos - start));
        if (!isFloat) {
            char* endp = nullptr;
            long long iv = std::strtoll(token.c_str(), &endp, 10);
            if (endp && *endp == '\0') {
                out = Value::makeInt(static_cast<int64_t>(iv));
                return true;
            }
        }
        char* endp = nullptr;
        double dv = std::strtod(token.c_str(), &endp);
        if (!endp || *endp != '\0') return false;
        out = Value::makeNumber(dv);
        return true;
    }

    bool parseArray(Value& out) {
        ++mDepth;
        ++mPos; // '['
        out = Value::makeArray();
        skipWs();
        if (mPos < mInput.size() && mInput[mPos] == ']') {
            ++mPos;
            --mDepth;
            return true;
        }
        while (true) {
            Value elem;
            if (!parseValue(elem)) { --mDepth; return false; }
            out.arrVal.push_back(std::move(elem));
            skipWs();
            if (mPos >= mInput.size()) { --mDepth; return false; }
            if (mInput[mPos] == ']') { ++mPos; --mDepth; return true; }
            if (mInput[mPos] != ',') { --mDepth; return false; }
            ++mPos;
        }
    }

    bool parseObject(Value& out) {
        ++mDepth;
        ++mPos; // '{'
        out = Value::makeObject();
        skipWs();
        if (mPos < mInput.size() && mInput[mPos] == '}') {
            ++mPos;
            --mDepth;
            return true;
        }
        while (true) {
            skipWs();
            std::string key;
            if (!parseString(key)) { --mDepth; return false; }
            skipWs();
            if (mPos >= mInput.size() || mInput[mPos] != ':') { --mDepth; return false; }
            ++mPos;
            Value val;
            if (!parseValue(val)) { --mDepth; return false; }
            out.objVal[std::move(key)] = std::move(val);
            skipWs();
            if (mPos >= mInput.size()) { --mDepth; return false; }
            if (mInput[mPos] == '}') { ++mPos; --mDepth; return true; }
            if (mInput[mPos] != ',') { --mDepth; return false; }
            ++mPos;
        }
    }
};

inline bool parse(std::string_view input, Value& out) {
    Parser p(input);
    return p.parse(out);
}

} // namespace nemc_cinema::json
