#import <Foundation/Foundation.h>
#import <errno.h>
#import <fcntl.h>
#import <limits.h>
#import <pwd.h>
#import <stdbool.h>
#import <stdint.h>
#import <stdio.h>
#import <stdlib.h>
#import <string.h>
#import <sys/stat.h>
#import <sys/types.h>
#import <unistd.h>

#ifndef RENAME_EXCL
#define RENAME_EXCL 0x00000004
#endif

static const NSUInteger kMaximumArtifactBytes = 16 * 1024 * 1024;
static NSString * const kProtocol = @"EC-ARCHAITECT-EVIDENCE-FS-V1";

static NSError *Failure(NSString *code, int value) {
    return [NSError errorWithDomain:@"EC.ArchAItect.EvidenceFS" code:value
                           userInfo:@{ NSLocalizedDescriptionKey: code }];
}

static BOOL WriteAll(int fd, const uint8_t *bytes, size_t length) {
    size_t offset = 0;
    while (offset < length) {
        ssize_t written = write(fd, bytes + offset, length - offset);
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) return NO;
        offset += (size_t)written;
    }
    return YES;
}

static NSData *ReadAll(int fd, NSError **error) {
    NSMutableData *result = [NSMutableData data];
    uint8_t buffer[32768];
    for (;;) {
        ssize_t count = read(fd, buffer, sizeof(buffer));
        if (count < 0 && errno == EINTR) continue;
        if (count < 0) { *error = Failure(@"EVIDENCE_READ_FAILED", errno); return nil; }
        if (count == 0) break;
        if (result.length + (NSUInteger)count > kMaximumArtifactBytes) {
            *error = Failure(@"EVIDENCE_SIZE_LIMIT", 0); return nil;
        }
        [result appendBytes:buffer length:(NSUInteger)count];
    }
    return result;
}

static BOOL ValidComponent(NSString *component) {
    if (![component isKindOfClass:NSString.class] || component.length == 0 || component.length > 128 ||
        [component isEqualToString:@"."] || [component isEqualToString:@".."] ||
        [component containsString:@"/"] || [component containsString:@"\\"]) return NO;
    NSCharacterSet *allowed = [NSCharacterSet characterSetWithCharactersInString:
        @"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-"];
    return [component rangeOfCharacterFromSet:allowed.invertedSet].location == NSNotFound;
}

static NSArray<NSString *> *Components(NSString *absolutePath) {
    if (![absolutePath isKindOfClass:NSString.class] || ![absolutePath hasPrefix:@"/"]) return nil;
    NSMutableArray<NSString *> *parts = [NSMutableArray array];
    for (NSString *part in [absolutePath componentsSeparatedByString:@"/"]) {
        if (part.length == 0) continue;
        if (!ValidComponent(part)) return nil;
        [parts addObject:part];
    }
    return parts;
}

static BOOL ValidateDirectory(int fd, BOOL privateDirectory, NSError **error) {
    struct stat info;
    if (fstat(fd, &info) != 0) { *error = Failure(@"EVIDENCE_DIRECTORY_STAT_FAILED", errno); return NO; }
    if (!S_ISDIR(info.st_mode)) { *error = Failure(@"EVIDENCE_DIRECTORY_INVALID", 0); return NO; }
    if (privateDirectory && (info.st_uid != geteuid() || info.st_gid != getegid() || (info.st_mode & 0777) != 0700)) {
        *error = Failure(@"EVIDENCE_PERMISSIONS_INVALID", 0); return NO;
    }
    return YES;
}

static int OpenAbsoluteDirectory(NSString *absolutePath, BOOL enforcePrivateSuffix, NSError **error) {
    NSArray<NSString *> *parts = Components(absolutePath);
    if (!parts) { *error = Failure(@"EVIDENCE_ROOT_INVALID", 0); return -1; }
    int current = open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (current < 0) { *error = Failure(@"EVIDENCE_ROOT_UNAVAILABLE", errno); return -1; }
    NSUInteger suffixStart = parts.count;
    if (enforcePrivateSuffix && parts.count >= 2 &&
        [parts[parts.count - 2] isEqualToString:@".ec-archaitech"] &&
        [parts.lastObject isEqualToString:@"data"]) suffixStart = parts.count - 2;
    for (NSUInteger index = 0; index < parts.count; index++) {
        int next = openat(current, parts[index].fileSystemRepresentation,
                          O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (next < 0) { close(current); *error = Failure(@"EVIDENCE_ROOT_UNAVAILABLE", errno); return -1; }
        close(current);
        current = next;
        BOOL privateComponent = enforcePrivateSuffix && index >= suffixStart;
        if (!ValidateDirectory(current, privateComponent, error)) { close(current); return -1; }
    }
    return current;
}

static NSString *CanonicalRoot(NSDictionary *request, NSError **error) {
#if defined(EVIDENCE_FS_TESTING)
    NSString *testRoot = request[@"testRoot"];
    if (testRoot) return testRoot;
#else
    (void)request;
#endif
    if (getuid() != geteuid()) { *error = Failure(@"EVIDENCE_ROOT_INVALID", 0); return nil; }
    struct passwd *account = getpwuid(getuid());
    if (!account || !account->pw_dir) { *error = Failure(@"EVIDENCE_ROOT_UNAVAILABLE", 0); return nil; }
    NSString *home = [NSString stringWithUTF8String:account->pw_dir];
    return [home stringByAppendingPathComponent:@".ec-archaitech/data"];
}

static BOOL PauseForTest(NSDictionary *request, NSString *stage, NSError **error) {
#if defined(EVIDENCE_FS_TESTING)
    if ([request[@"testPauseAt"] isEqualToString:stage]) {
        const char *ready = [[NSString stringWithFormat:@"READY %@\n", stage] UTF8String];
        if (!WriteAll(3, (const uint8_t *)ready, strlen(ready))) {
            *error = Failure(@"EVIDENCE_TEST_BARRIER_FAILED", errno); return NO;
        }
        uint8_t release = 0;
        for (;;) {
            ssize_t count = read(3, &release, 1);
            if (count < 0 && errno == EINTR) continue;
            if (count != 1 || release != 'G') { *error = Failure(@"EVIDENCE_TEST_BARRIER_FAILED", errno); return NO; }
            break;
        }
    }
#else
    (void)request; (void)stage; (void)error;
#endif
    return YES;
}

static BOOL CheckDirectoryEntry(int parentFD, NSString *name, int childFD, NSError **error) {
    struct stat named, opened;
    if (fstat(childFD, &opened) != 0 || fstatat(parentFD, name.fileSystemRepresentation, &named, AT_SYMLINK_NOFOLLOW) != 0) {
        *error = Failure(@"EVIDENCE_PATH_RACE", errno); return NO;
    }
    if (!S_ISDIR(named.st_mode) || named.st_dev != opened.st_dev || named.st_ino != opened.st_ino) {
        *error = Failure(@"EVIDENCE_PATH_RACE", 0); return NO;
    }
    return YES;
}

static NSArray<NSString *> *EvidenceComponents(NSString *relativePath, NSError **error) {
    if (![relativePath isKindOfClass:NSString.class] || [relativePath hasPrefix:@"/"] ||
        [relativePath containsString:@"\\"]) { *error = Failure(@"EVIDENCE_PATH_INVALID", 0); return nil; }
    NSArray *parts = [relativePath componentsSeparatedByString:@"/"];
    BOOL validRevision = NO;
    NSString *revision = parts.count == 6 ? (NSString *)parts[3] : @"";
    if (parts.count == 6 && [revision hasPrefix:@"r"] && revision.length > 1) {
        validRevision = YES;
        for (NSUInteger index = 1; index < revision.length; index++) {
            unichar character = [revision characterAtIndex:index];
            if (character < '0' || character > '9') { validRevision = NO; break; }
        }
    }
    if (parts.count != 6 || ![parts[0] isEqualToString:@"qualification-evidence"] ||
        !ValidComponent(parts[1]) || !ValidComponent(parts[2]) || !ValidComponent(parts[4]) || !ValidComponent(parts[5]) ||
        !validRevision) {
        *error = Failure(@"EVIDENCE_PATH_INVALID", 0); return nil;
    }
    for (NSString *part in parts) if (!ValidComponent(part)) { *error = Failure(@"EVIDENCE_PATH_INVALID", 0); return nil; }
    return parts;
}

static BOOL OpenEvidenceDirectories(int rootFD, NSArray<NSString *> *parts, NSDictionary *request,
                                    NSMutableArray<NSNumber *> *fds, NSError **error) {
    int parent = rootFD;
    NSArray<NSString *> *directoryNames = [parts subarrayWithRange:NSMakeRange(0, parts.count - 1)];
    for (NSUInteger index = 0; index < directoryNames.count; index++) {
        NSString *name = directoryNames[index];
        int child = openat(parent, name.fileSystemRepresentation, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (child < 0 && errno == ENOENT && ![request[@"operation"] isEqualToString:@"resolve"]) {
            BOOL created = mkdirat(parent, name.fileSystemRepresentation, 0700) == 0;
            if (!created && errno != EEXIST) {
                *error = Failure(@"EVIDENCE_DIRECTORY_CREATE_FAILED", errno); return NO;
            }
            if (created && fsync(parent) != 0) { *error = Failure(@"EVIDENCE_SYNC_FAILED", errno); return NO; }
            child = openat(parent, name.fileSystemRepresentation, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
            if (child >= 0 && created && fchmod(child, 0700) != 0) { close(child); *error = Failure(@"EVIDENCE_PERMISSIONS_INVALID", errno); return NO; }
        }
        if (child < 0) { *error = Failure(errno == ELOOP ? @"EVIDENCE_SYMLINK_REJECTED" : @"EVIDENCE_DIRECTORY_UNAVAILABLE", errno); return NO; }
        if (!ValidateDirectory(child, YES, error) || !CheckDirectoryEntry(parent, name, child, error)) { close(child); return NO; }
        [fds addObject:@(child)];
        parent = child;
        NSString *stage = [NSString stringWithFormat:@"directory-%lu", (unsigned long)index];
        if (!PauseForTest(request, stage, error)) return NO;
    }
    return YES;
}

static BOOL VerifyDirectoryChain(int rootFD, NSArray<NSNumber *> *fds, NSArray<NSString *> *parts, NSError **error) {
    int parent = rootFD;
    for (NSUInteger index = 0; index < fds.count; index++) {
        if (!CheckDirectoryEntry(parent, parts[index], fds[index].intValue, error)) return NO;
        parent = fds[index].intValue;
    }
    return YES;
}

static NSData *DecodeBytes(NSString *encoded, NSError **error) {
    if (![encoded isKindOfClass:NSString.class] || encoded.length > ((kMaximumArtifactBytes + 2) / 3) * 4) {
        *error = Failure(@"EVIDENCE_SIZE_LIMIT", 0); return nil;
    }
    NSData *bytes = [[NSData alloc] initWithBase64EncodedString:encoded options:0];
    if (!bytes || bytes.length > kMaximumArtifactBytes) { *error = Failure(@"EVIDENCE_REQUEST_INVALID", 0); return nil; }
    return bytes;
}

static NSDictionary *Publish(NSDictionary *request, int rootFD, NSArray<NSString *> *parts, NSError **error) {
    NSMutableArray<NSNumber *> *fds = [NSMutableArray array];
    if (!OpenEvidenceDirectories(rootFD, parts, request, fds, error)) { for (NSNumber *fd in fds) close(fd.intValue); return nil; }
    int directoryFD = fds.lastObject.intValue;
    NSString *pending = nil;
    BOOL pendingCreated = NO;
    BOOL published = NO;
    NSDictionary *result = nil;
    if (!VerifyDirectoryChain(rootFD, fds, [parts subarrayWithRange:NSMakeRange(0, parts.count - 1)], error)) goto cleanup;
    if (!PauseForTest(request, @"before-pending-create", error)) goto cleanup;
    if (!VerifyDirectoryChain(rootFD, fds, [parts subarrayWithRange:NSMakeRange(0, parts.count - 1)], error)) goto cleanup;
    NSData *bytes = DecodeBytes(request[@"bytesBase64"], error);
    if (!bytes) goto cleanup;
    NSString *finalName = parts.lastObject;
    pending = [NSString stringWithFormat:@".pending-%@", NSUUID.UUID.UUIDString.lowercaseString];
    int fileFD = openat(directoryFD, pending.fileSystemRepresentation,
                        O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fileFD < 0) { *error = Failure(@"EVIDENCE_PENDING_CREATE_FAILED", errno); goto cleanup; }
    pendingCreated = YES;
    struct stat pendingInfo;
    if (fchmod(fileFD, 0600) != 0 || fstat(fileFD, &pendingInfo) != 0 || !S_ISREG(pendingInfo.st_mode) ||
        pendingInfo.st_uid != geteuid() || pendingInfo.st_gid != getegid() ||
        (pendingInfo.st_mode & 0777) != 0600 || pendingInfo.st_nlink != 1 ||
        !WriteAll(fileFD, bytes.bytes, bytes.length) || fsync(fileFD) != 0) {
        *error = Failure(@"EVIDENCE_PENDING_WRITE_FAILED", errno); close(fileFD); goto cleanup;
    }
    if (close(fileFD) != 0) { *error = Failure(@"EVIDENCE_PENDING_WRITE_FAILED", errno); goto cleanup; }
    if (!PauseForTest(request, @"before-publication", error)) goto cleanup;
    if (!VerifyDirectoryChain(rootFD, fds, [parts subarrayWithRange:NSMakeRange(0, parts.count - 1)], error)) goto cleanup;
    if (renameatx_np(directoryFD, pending.fileSystemRepresentation, directoryFD, finalName.fileSystemRepresentation, RENAME_EXCL) != 0) {
        int saved = errno;
        *error = Failure(saved == EEXIST ? @"EVIDENCE_ARTIFACT_EXISTS" : @"EVIDENCE_PUBLICATION_FAILED", saved);
        goto cleanup;
    }
    pendingCreated = NO;
    published = YES;
    if (!PauseForTest(request, @"after-publication", error)) goto cleanup;
#if defined(EVIDENCE_FS_TESTING)
    if ([request[@"testFailAt"] isEqualToString:@"directory-sync"]) {
        *error = Failure(@"EVIDENCE_PUBLICATION_INDETERMINATE", 0);
        goto cleanup;
    }
#endif
    if (fsync(directoryFD) != 0) { *error = Failure(@"EVIDENCE_PUBLICATION_INDETERMINATE", errno); goto cleanup; }
    int resultFD = openat(directoryFD, finalName.fileSystemRepresentation, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (resultFD < 0) { *error = Failure(@"EVIDENCE_PUBLICATION_INDETERMINATE", errno); goto cleanup; }
    struct stat info;
    if (fstat(resultFD, &info) != 0 || !S_ISREG(info.st_mode) || info.st_uid != geteuid() || info.st_gid != getegid() ||
        (info.st_mode & 0777) != 0600 || info.st_nlink != 1 || (NSUInteger)info.st_size != bytes.length) {
        close(resultFD); *error = Failure(@"EVIDENCE_PUBLICATION_INDETERMINATE", 0); goto cleanup;
    }
    NSError *readError = nil;
    NSData *observed = ReadAll(resultFD, &readError);
    close(resultFD);
    if (!observed || ![observed isEqualToData:bytes]) { *error = Failure(@"EVIDENCE_PUBLICATION_INDETERMINATE", 0); goto cleanup; }
    if (!VerifyDirectoryChain(rootFD, fds, [parts subarrayWithRange:NSMakeRange(0, parts.count - 1)], error)) goto cleanup;
    result = @{ @"ok": @YES, @"published": @YES };
cleanup:
    if (!published && pendingCreated) unlinkat(directoryFD, pending.fileSystemRepresentation, 0);
    for (NSNumber *fd in fds.reverseObjectEnumerator) close(fd.intValue);
    return result;
}

static NSDictionary *Resolve(NSDictionary *request, int rootFD, NSArray<NSString *> *parts, NSError **error) {
    NSMutableArray<NSNumber *> *fds = [NSMutableArray array];
    if (!OpenEvidenceDirectories(rootFD, parts, request, fds, error)) { for (NSNumber *fd in fds) close(fd.intValue); return nil; }
    NSDictionary *result = nil;
    if (!VerifyDirectoryChain(rootFD, fds, [parts subarrayWithRange:NSMakeRange(0, parts.count - 1)], error)) goto cleanupResolve;
    int directoryFD = fds.lastObject.intValue;
    NSString *name = parts.lastObject;
    struct stat before;
    if (fstatat(directoryFD, name.fileSystemRepresentation, &before, AT_SYMLINK_NOFOLLOW) != 0 || !S_ISREG(before.st_mode)) {
        *error = Failure(@"EVIDENCE_INTEGRITY_FAILURE", errno); goto cleanupResolve;
    }
    if (!PauseForTest(request, @"artifact-before-open", error)) goto cleanupResolve;
    int fileFD = openat(directoryFD, name.fileSystemRepresentation, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fileFD < 0) { *error = Failure(@"EVIDENCE_INTEGRITY_FAILURE", errno); goto cleanupResolve; }
    struct stat opened;
    if (fstat(fileFD, &opened) != 0 || !S_ISREG(opened.st_mode) || opened.st_uid != geteuid() || opened.st_gid != getegid() ||
        (opened.st_mode & 0777) != 0600 || opened.st_nlink != 1 ||
        before.st_dev != opened.st_dev || before.st_ino != opened.st_ino || opened.st_size < 0 ||
        (NSUInteger)opened.st_size > kMaximumArtifactBytes) {
        close(fileFD); *error = Failure(@"EVIDENCE_INTEGRITY_FAILURE", 0); goto cleanupResolve;
    }
    NSError *readError = nil;
    NSData *bytes = ReadAll(fileFD, &readError);
    struct stat after;
    BOOL stable = fstat(fileFD, &after) == 0 && after.st_dev == opened.st_dev && after.st_ino == opened.st_ino &&
        after.st_size == opened.st_size && after.st_nlink == 1 &&
        fstatat(directoryFD, name.fileSystemRepresentation, &before, AT_SYMLINK_NOFOLLOW) == 0 &&
        before.st_dev == opened.st_dev && before.st_ino == opened.st_ino;
    close(fileFD);
    if (!bytes || !stable || !VerifyDirectoryChain(rootFD, fds, [parts subarrayWithRange:NSMakeRange(0, parts.count - 1)], error)) {
        if (!*error) *error = Failure(@"EVIDENCE_PATH_RACE", 0);
        goto cleanupResolve;
    }
    result = @{ @"ok": @YES, @"bytesBase64": [bytes base64EncodedStringWithOptions:0] };
cleanupResolve:
    for (NSNumber *fd in fds.reverseObjectEnumerator) close(fd.intValue);
    return result;
}

static NSDictionary *Run(NSDictionary *request, NSError **error) {
    NSArray *allowed = @[ @"protocol", @"operation", @"relativePath", @"bytesBase64" ];
#if defined(EVIDENCE_FS_TESTING)
    allowed = [allowed arrayByAddingObjectsFromArray:@[@"testRoot", @"testPauseAt", @"testFailAt"]];
#endif
    if (![request isKindOfClass:NSDictionary.class] ||
        ![[NSSet setWithArray:request.allKeys] isSubsetOfSet:[NSSet setWithArray:allowed]] ||
        ![request[@"protocol"] isEqualToString:kProtocol]) {
        *error = Failure(@"EVIDENCE_REQUEST_INVALID", 0); return nil;
    }
    NSString *operation = request[@"operation"];
    if (![operation isEqualToString:@"publish"] && ![operation isEqualToString:@"resolve"]) {
        *error = Failure(@"EVIDENCE_REQUEST_INVALID", 0); return nil;
    }
    if ([operation isEqualToString:@"publish"] != (request[@"bytesBase64"] != nil)) {
        *error = Failure(@"EVIDENCE_REQUEST_INVALID", 0); return nil;
    }
    NSArray<NSString *> *parts = EvidenceComponents(request[@"relativePath"], error);
    if (!parts) return nil;
    NSString *rootPath = CanonicalRoot(request, error);
    if (!rootPath) return nil;
    int rootFD = OpenAbsoluteDirectory(rootPath, YES, error);
    if (rootFD < 0) return nil;
    if (!ValidateDirectory(rootFD, YES, error)) { close(rootFD); return nil; }
    NSDictionary *result = [operation isEqualToString:@"publish"] ? Publish(request, rootFD, parts, error) : Resolve(request, rootFD, parts, error);
    close(rootFD);
    return result;
}

int main(void) {
    @autoreleasepool {
        umask(0077);
        NSMutableData *input = [NSMutableData data]; uint8_t buffer[32768];
        for (;;) {
            ssize_t count = read(STDIN_FILENO, buffer, sizeof(buffer));
            if (count < 0 && errno == EINTR) continue;
            if (count < 0) return 2;
            if (count == 0) break;
            if (input.length + (NSUInteger)count > ((kMaximumArtifactBytes + 2) / 3) * 4 + 65536) return 2;
            [input appendBytes:buffer length:(NSUInteger)count];
        }
        NSError *parseError = nil;
        id parsed = [NSJSONSerialization JSONObjectWithData:input options:NSJSONReadingFragmentsAllowed error:&parseError];
        NSError *error = nil;
        NSDictionary *result = parsed ? Run(parsed, &error) : nil;
        NSDictionary *response = result ?: @{ @"ok": @NO, @"code": error.localizedDescription ?: @"EVIDENCE_HELPER_FAILED" };
        NSData *output = [NSJSONSerialization dataWithJSONObject:response options:NSJSONWritingFragmentsAllowed error:nil];
        if (!output || !WriteAll(STDOUT_FILENO, output.bytes, output.length) || !WriteAll(STDOUT_FILENO, (const uint8_t *)"\n", 1)) return 3;
        return result ? 0 : 1;
    }
}
